import { CLOSE, CODE_TTL_MS, type ClientFrame, type ClientFrameOf, type ErrorCode, newNonce, PROTO, type RelayFrameOf, sameText, sha256, signStatement, verifyStatement } from "@omp-mesh/protocol";
import type { Conn, Conversation, Hub } from "./hub";
import { devicePolicy } from "./inbox";
import type { SourceLimiter } from "./limiter";
import { changedMail, syncMail } from "./mail";
import { dropAgent, landed, receiptOf, sendsToTell } from "./store/deliveries";
import {
	activeDevices,
	audit,
	codeById,
	createDevice,
	deviceById,
	deviceByKey,
	type DeviceRow,
	MAX_DEVICES_PER_MEMBER,
	memberById,
	memberName,
	ownersFor,
} from "./store/directory";

/** What an unknown code's secret is compared against, so that finding none costs the same. */
const NO_HASH = sha256("");
/** How long after the challenge a connection that carries no open code has to answer. */
const ANSWER_MS = 30_000;

function refuse(hub: Hub, conn: Conn, code: ErrorCode, close: number, extra?: Pick<RelayFrameOf<"error">, "proto" | "retry_after_ms">): void {
	hub.quiet.say(`refused: ${code}`, `refused a connection from ${conn.source}: ${code}`, hub.store.now());
	hub.send(conn, { t: "error", code, ...extra });
	hub.close(conn, close);
}

/** Tells a removed device why. */
function refuseRemoved(hub: Hub, conn: Conn, device: DeviceRow | undefined): void {
	refuse(hub, conn, device?.revoked_why === "code_reused" ? "code_reused" : "removed", CLOSE.revoked);
}

/**
 * Turns a person's machine away for now: it keeps trying, and is let in once their suspension is lifted, or GitHub
 * has answered again.
 */
function turnedOut(hub: Hub, conn: Conn, memberId: string): boolean {
	const member = memberById(hub.store.db, memberId);
	if (member && (member.suspended_at !== null || member.lapsed_at !== null)) {
		refuse(hub, conn, "suspended", CLOSE.suspended);
		return true;
	}
	if (!hub.waits(memberId)) return false;
	refuse(hub, conn, "unavailable", CLOSE.failed);
	return true;
}

/**
 * Turns away a try at joining. Only failures are limited, so whoever holds a live code is not locked out by what others
 * at the same address tried.
 */
function turnAway(hub: Hub, limiter: SourceLimiter, conn: Conn): void {
	const now = hub.store.now();
	const wait = limiter.blockedFor(conn.source, now);
	if (wait > 0) return refuse(hub, conn, "rate_limited", CLOSE.unauthorized, { retry_after_ms: wait });
	limiter.fail(conn.source, now);
	refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
}

export function handshake(hub: Hub, limiter: SourceLimiter, conn: Conn, frame: ClientFrame): void {
	if (conn.stage === "new" && frame.t === "hi") return hi(hub, limiter, conn, frame);
	if (conn.stage === "challenged") {
		switch (frame.t) {
			case "enroll":
				return enroll(hub, limiter, conn, frame);
			case "catalog_get":
				return catalogGet(hub, conn, frame);
			case "leave":
				return leave(hub, conn, frame);
			case "hello":
				return hello(hub, conn, frame);
		}
	}
	refuse(hub, conn, "bad_frame", CLOSE.bad);
}

function hi(hub: Hub, limiter: SourceLimiter, conn: Conn, frame: ClientFrameOf<"hi">): void {
	if (frame.proto !== PROTO) return refuse(hub, conn, "unsupported", CLOSE.version, { proto: PROTO });
	const db = hub.store.db;
	const code = frame.code ? codeById(db, frame.code) : undefined;
	// Nobody is asked to join with a dead code. A used one within its life is let through, so that `enroll` can tell a
	// second use from the first machine's retry.
	if (frame.code && (!code || code.expires_at <= hub.store.now() || !memberById(db, code.member_id))) return turnAway(hub, limiter, conn);
	if (code && turnedOut(hub, conn, code.member_id)) return;
	const open = code?.device_id === null ? code : undefined;
	const owners = open ? ownersFor(db, open.member_id) : [];
	const joins = open ? memberName(db, open.member_id) : undefined;
	conn.stage = "challenged";
	conn.clientNonce = frame.nonce;
	conn.relayNonce = newNonce();
	// With a code a person is being asked whether to join.
	clearTimeout(conn.timer);
	conn.timer = setTimeout(() => hub.close(conn, CLOSE.bad), open ? CODE_TTL_MS : ANSWER_MS);
	hub.send(conn, {
		t: "challenge",
		relay_key: hub.key.publicKey,
		nonce: conn.relayNonce,
		owners,
		member: joins,
		sig: signStatement(hub.key, ["challenge", hub.key.publicKey, frame.nonce, conn.relayNonce, owners, joins ?? ""]),
	});
}

function enroll(hub: Hub, limiter: SourceLimiter, conn: Conn, frame: ClientFrameOf<"enroll">): void {
	const db = hub.store.db;
	const now = hub.store.now();
	const code = codeById(db, frame.code);
	const secretMatches = sameText(sha256(frame.secret), code?.secret_hash ?? NO_HASH);
	const fail = () => turnAway(hub, limiter, conn);
	if (!code || !secretMatches) return fail();
	const signed = verifyStatement(frame.key, ["enroll", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.code, frame.secret, frame.key, frame.name], frame.sig);
	if (!signed) return fail();
	if (hub.isRevokedKey(frame.key)) return refuseRemoved(hub, conn, deviceByKey(db, frame.key));
	const member = memberById(db, code.member_id);
	if (!member) return fail();
	if (turnedOut(hub, conn, member.id)) return;

	let device = code.device_id ? deviceById(db, code.device_id) : undefined;
	if (device) {
		if (device.key !== frame.key) {
			// Somebody else has the code: within its life, trust neither what it made nor this attempt.
			if (code.expires_at > now && device.revoked_at === null) {
				hub.log(`a used join code of ${member.name}'s was tried again from ${conn.source}; get a new code to join again`);
				hub.revoke(device.id, "enroll", "code_reused");
				return refuse(hub, conn, "code_reused", CLOSE.revoked);
			}
			return device.revoked_why === "code_reused" ? refuse(hub, conn, "code_reused", CLOSE.revoked) : fail();
		}
		if (device.revoked_at !== null) return refuseRemoved(hub, conn, device);
	} else {
		if (code.expires_at <= now) return fail();
		if (deviceByKey(db, frame.key)) return refuse(hub, conn, "id_conflict", CLOSE.unauthorized);
		if (activeDevices(db, code.member_id).length >= MAX_DEVICES_PER_MEMBER) return refuse(hub, conn, "forbidden", CLOSE.unauthorized);
		device = hub.store.tx(at => {
			const created = createDevice(db, code.member_id, frame.name, frame.key, code, at);
			if (frame.vouch) db.query("UPDATE devices SET vouch_code = ?, vouch_mac = ? WHERE id = ?").run(code.id, frame.vouch, created.id);
			db.query("UPDATE enroll_codes SET device_id = ? WHERE id = ?").run(created.id, code.id);
			audit(db, at, created.id, "enroll", code.id, { person: code.member_id });
			return created;
		});
		hub.log(`${member.name}'s ${device.name} joined`);
		hub.pushDevices(code.member_id);
	}
	const others = activeDevices(db, code.member_id).filter(other => other.id !== device.id).length;
	hub.send(conn, { t: "enrolled", device: device.id, member: member.name, name: device.name, others });
	hub.send(conn, hub.catalogFrame(hub.catalogPayload(code.member_id)));
	hub.close(conn, CLOSE.done);
}

function catalogGet(hub: Hub, conn: Conn, frame: ClientFrameOf<"catalog_get">): void {
	const device = deviceById(hub.store.db, frame.device);
	if (!device || !verifyStatement(device.key, ["catalog-get", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.device], frame.sig)) {
		return refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	}
	if (device.revoked_at !== null || hub.isRevokedKey(device.key)) return refuseRemoved(hub, conn, device);
	if (turnedOut(hub, conn, device.member_id)) return;
	hub.send(conn, hub.catalogFrame(hub.catalogPayload(device.member_id)));
	hub.close(conn, CLOSE.done);
}

/** A device removes itself. What it added stays, and what it had taken but never settled goes to the person's others. */
function leave(hub: Hub, conn: Conn, frame: ClientFrameOf<"leave">): void {
	const device = deviceById(hub.store.db, frame.device);
	if (!device || !verifyStatement(device.key, ["leave", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.device], frame.sig)) {
		return refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	}
	if (device.revoked_at !== null || hub.isRevokedKey(device.key)) return refuseRemoved(hub, conn, device);
	hub.revoke(device.id, device.id, "left");
	hub.send(conn, { t: "left" });
	hub.close(conn, CLOSE.done);
}

function hello(hub: Hub, conn: Conn, frame: ClientFrameOf<"hello">): void {
	const db = hub.store.db;
	const device = deviceById(db, frame.device);
	const signed =
		device &&
		verifyStatement(
			device.key,
			["hello", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.device, frame.instance, frame.agent_key, frame.projects, frame.opened],
			frame.sig,
		);
	if (!device || !signed) return refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	// The list of removed keys holds even if the database has been made to forget.
	if (device.revoked_at !== null || hub.isRevokedKey(device.key)) return refuseRemoved(hub, conn, device);
	if (turnedOut(hub, conn, device.member_id)) return;
	const member = memberName(db, device.member_id);
	const bound = db.query<{ mail_key: string | null }, [string]>("SELECT mail_key FROM devices WHERE id = ?").get(device.id)?.mail_key;
	const mail = frame.mail;
	if (mail) {
		const valid = verifyStatement(device.key, ["mail-device", hub.key.publicKey, member, device.id, device.name, device.key, mail.encryption_key], mail.sig);
		if (!valid || (bound && bound !== mail.encryption_key)) return refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	}

	const agent = hub.commit((fx, now) => {
		if (mail && !bound) {
			db.query("UPDATE devices SET mail_key = ?, mail_sig = ? WHERE id = ?").run(mail.encryption_key, mail.sig, device.id);
			if (device.vouched) changedMail(db, device.member_id, now);
		}
		// Batches this process left may be sent by a later one; only from this machine.
		db.query("INSERT INTO usage_batches(instance, device_id, seq, at) VALUES(?, ?, 0, ?) ON CONFLICT(instance) DO UPDATE SET at = excluded.at WHERE device_id = excluded.device_id").run(
			frame.instance,
			device.id,
			now,
		);
		let found = db
			.query<{ id: string; handle: string; opened_at: number; counted: number }, [string, string]>("SELECT id, handle, opened_at, counted FROM agents WHERE device_id = ? AND agent_key = ?")
			.get(device.id, frame.agent_key);
		if (found) {
			// Whatever the previous connection held is settled before this one speaks.
			dropAgent(db, fx, found.id, now);
			if (frame.opened) found.opened_at = now;
			db.query("UPDATE agents SET instance = ?, online = 1, offline_at = NULL, retired_at = NULL, opened_at = ?, last_seen_at = ? WHERE id = ?").run(frame.instance, found.opened_at, now, found.id);
			db.query("UPDATE deliveries SET passed_agent = NULL, deadline = NULL WHERE passed_agent = ? AND state = 'pending'").run(found.id);
		} else {
			const next = db.query<{ n: number }, [string]>("UPDATE devices SET next_handle = next_handle + 1 WHERE id = ? RETURNING next_handle - 1 AS n").get(device.id);
			if (!next) throw new Error("device vanished");
			found = { id: crypto.randomUUID(), handle: `${device.name}.${next.n}`, opened_at: now, counted: 0 };
			db.query("INSERT INTO agents(id, device_id, member_id, agent_key, handle, instance, online, opened_at, last_seen_at) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)").run(
				found.id,
				device.id,
				device.member_id,
				frame.agent_key,
				found.handle,
				frame.instance,
				now,
				now,
			);
		}
		return found;
	});

	const previous = hub.live.get(agent.id);
	const same = previous?.instance === frame.instance ? previous : undefined;
	const conversation: Conversation = {
		agentId: agent.id,
		deviceId: device.id,
		deviceKey: device.key,
		memberId: device.member_id,
		member,
		address: `${member}@${agent.handle}`,
		instance: frame.instance,
		declared: [...new Set(frame.projects)],
		inbox: frame.inbox === true,
		policy: devicePolicy(db, device.id),
		accepted: new Map(),
		mail: mail && { projects: frame.mail_projects ?? [], directory: new Map() },
		legacy: !mail && !bound && !frame.inbox,
		state: same?.state ?? "idle",
		branch: same?.branch,
		issue: same?.issue,
		work: same?.work ?? [],
		stateSince: same?.stateSince ?? hub.store.now(),
		typedAt: same?.typedAt,
		activeAt: hub.store.now(),
		openedAt: agent.opened_at,
		sends: previous?.sends ?? [],
		conn,
		lostAt: 0,
		catalog: hub.catalogPayload(device.member_id),
		welcomed: "",
		waiting: "",
		limitLoggedAt: previous?.limitLoggedAt ?? 0,
		vouched: device.vouched === 1,
		joined: [],
		private: same?.private ?? false,
		// The flag of one just counted may not be written yet.
		counted: previous?.counted === true || agent.counted === 1,
	};
	const before = previous ? hub.joined(previous) : [];
	hub.live.set(agent.id, conversation);
	const replaced = previous?.conn;
	if (replaced) {
		// Its closing is not this conversation going away.
		replaced.conversation = undefined;
		hub.close(replaced, same ? CLOSE.done : CLOSE.replaced);
	}

	conn.stage = "live";
	conn.conversation = conversation;
	clearTimeout(conn.timer);
	hub.send(conn, hub.welcomeFrame(conversation));
	hub.send(conn, hub.devicesFrame(device.member_id));
	hub.send(conn, hub.catalogFrame(conversation.catalog));
	if (mail && !bound) {
		for (const c of hub.live.values()) if (c.deviceId === device.id) c.legacy = false;
	}
	syncMail(hub, mail && !bound && device.vouched ? undefined : conversation);
	hub.sendPresenceTo(conversation);
	for (const row of sendsToTell(db, device.member_id, agent.id, hub.store.now())) hub.send(conn, receiptOf(row));
	if (conversation.vouched) hub.send(conn, { t: "landed", items: landed(db, device.member_id, hub.store.now()) });
	hub.syncWaiting();
	hub.log(`${conversation.address} connected`);
	hub.markPresence([...before, ...hub.joined(conversation)]);
	hub.route();
}
