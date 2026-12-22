import { CLOSE, CODE_TTL_MS, type ClientFrame, type ClientFrameOf, type ErrorCode, newNonce, PROTO, sameText, sha256, signStatement, verifyStatement } from "@omp-mesh/protocol";
import type { Conn, Conversation, Hub } from "./hub";
import type { SourceLimiter } from "./limiter";
import { dropAgent, landed, openSends, receiptOf } from "./store/deliveries";
import {
	activeDevices,
	audit,
	codeById,
	codeIsOpen,
	createDevice,
	deviceById,
	deviceByKey,
	MAX_CODE_FAILURES,
	MAX_DEVICES_PER_MEMBER,
	memberName,
	ownersFor,
} from "./store/directory";

/** What an unknown code's secret is compared against, so that finding none costs the same. */
const NO_HASH = sha256("");
/** How long after the challenge a connection that carries no open code has to answer. */
const ANSWER_MS = 30_000;

function refuse(hub: Hub, conn: Conn, code: ErrorCode, close: number): void {
	hub.send(conn, { t: "error", code });
	hub.close(conn, close);
}

export function handshake(hub: Hub, limiter: SourceLimiter, conn: Conn, frame: ClientFrame): void {
	if (conn.stage === "new" && frame.t === "hi") return hi(hub, conn, frame);
	if (conn.stage === "challenged") {
		switch (frame.t) {
			case "enroll":
				return enroll(hub, limiter, conn, frame);
			case "catalog_get":
				return catalogGet(hub, conn, frame);
			case "hello":
				return hello(hub, conn, frame);
		}
	}
	refuse(hub, conn, "bad_frame", CLOSE.bad);
}

function hi(hub: Hub, conn: Conn, frame: ClientFrameOf<"hi">): void {
	if (frame.proto !== PROTO) return refuse(hub, conn, "unsupported", CLOSE.version);
	const db = hub.store.db;
	const code = frame.code ? codeById(db, frame.code) : undefined;
	const open = code && codeIsOpen(code, hub.store.now()) ? code : undefined;
	const owners = open ? ownersFor(db, open.member_id) : [];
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
		sig: signStatement(hub.key, ["challenge", hub.key.publicKey, frame.nonce, conn.relayNonce, owners]),
	});
}

function enroll(hub: Hub, limiter: SourceLimiter, conn: Conn, frame: ClientFrameOf<"enroll">): void {
	const db = hub.store.db;
	const now = hub.store.now();
	if (limiter.blocked(conn.source, now)) return refuse(hub, conn, "rate_limited", CLOSE.unauthorized);
	const code = codeById(db, frame.code);
	const secretMatches = sameText(sha256(frame.secret), code?.secret_hash ?? NO_HASH);
	const fail = () => {
		limiter.fail(conn.source, now);
		refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	};
	if (!code || !secretMatches || code.failures >= MAX_CODE_FAILURES) {
		if (code) hub.store.tx(() => db.query("UPDATE enroll_codes SET failures = failures + 1 WHERE id = ?").run(code.id));
		return fail();
	}
	const signed = verifyStatement(frame.key, ["enroll", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.code, frame.secret, frame.key, frame.name], frame.sig);
	if (!signed) return fail();
	if (hub.isRevokedKey(frame.key)) return refuse(hub, conn, "unauthorized", CLOSE.revoked);
	const member = db.query<{ name: string }, [string]>("SELECT name FROM members WHERE id = ? AND removed_at IS NULL").get(code.member_id);
	if (!member) return fail();

	let device = code.device_id ? deviceById(db, code.device_id) : undefined;
	if (device) {
		if (device.key !== frame.key) {
			// Somebody else has the code: within its life, trust neither what it made nor this attempt.
			if (code.expires_at > now && device.revoked_at === null) {
				hub.store.tx(at => audit(db, at, "enroll", "code_reused", device?.id ?? code.id));
				hub.revoke(device.id, "code_reused");
			}
			return fail();
		}
		if (device.revoked_at !== null) return refuse(hub, conn, "unauthorized", CLOSE.revoked);
	} else {
		if (code.expires_at <= now) return fail();
		if (deviceByKey(db, frame.key)) return refuse(hub, conn, "id_conflict", CLOSE.unauthorized);
		if (activeDevices(db, code.member_id).length >= MAX_DEVICES_PER_MEMBER) return refuse(hub, conn, "forbidden", CLOSE.unauthorized);
		device = hub.store.tx(at => {
			const created = createDevice(db, code.member_id, frame.name, frame.key, code.made_by, at);
			if (frame.vouch) db.query("UPDATE devices SET vouch_code = ?, vouch_mac = ? WHERE id = ?").run(code.id, frame.vouch, created.id);
			db.query("UPDATE enroll_codes SET device_id = ? WHERE id = ?").run(created.id, code.id);
			audit(db, at, created.id, "enroll", code.id);
			return created;
		});
		hub.pushDevices(code.member_id);
	}
	hub.send(conn, { t: "enrolled", device: device.id, member: member.name, name: device.name });
	hub.send(conn, hub.catalogFrame(hub.catalogPayload(code.member_id)));
	hub.close(conn, 1000);
}

function catalogGet(hub: Hub, conn: Conn, frame: ClientFrameOf<"catalog_get">): void {
	const device = deviceById(hub.store.db, frame.device);
	if (!device || !verifyStatement(device.key, ["catalog-get", hub.key.publicKey, conn.clientNonce, conn.relayNonce, frame.device], frame.sig)) {
		return refuse(hub, conn, "unauthorized", CLOSE.unauthorized);
	}
	if (device.revoked_at !== null) return refuse(hub, conn, "unauthorized", CLOSE.revoked);
	hub.send(conn, hub.catalogFrame(hub.catalogPayload(device.member_id)));
	hub.close(conn, 1000);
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
	if (device.revoked_at !== null) return refuse(hub, conn, "unauthorized", CLOSE.revoked);

	const agent = hub.commit((fx, now) => {
		let found = db.query<{ id: string; handle: string; opened_at: number }, [string, string]>("SELECT id, handle, opened_at FROM agents WHERE device_id = ? AND agent_key = ?").get(device.id, frame.agent_key);
		if (found) {
			// Whatever the previous connection held is settled before this one speaks.
			dropAgent(db, fx, found.id, now);
			if (frame.opened) found.opened_at = now;
			db.query("UPDATE agents SET instance = ?, online = 1, offline_at = NULL, retired_at = NULL, opened_at = ?, last_seen_at = ? WHERE id = ?").run(frame.instance, found.opened_at, now, found.id);
			db.query("UPDATE deliveries SET passed_agent = NULL, deadline = NULL WHERE passed_agent = ? AND state = 'pending'").run(found.id);
		} else {
			const next = db.query<{ n: number }, [string]>("UPDATE devices SET next_handle = next_handle + 1 WHERE id = ? RETURNING next_handle - 1 AS n").get(device.id);
			if (!next) throw new Error("device vanished");
			found = { id: crypto.randomUUID(), handle: `${device.name}.${next.n}`, opened_at: now };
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
	const member = memberName(db, device.member_id);
	const conversation: Conversation = {
		agentId: agent.id,
		deviceId: device.id,
		deviceKey: device.key,
		memberId: device.member_id,
		member,
		address: `${member}@${agent.handle}`,
		instance: frame.instance,
		declared: [...new Set(frame.projects)],
		state: same?.state ?? "idle",
		branch: same?.branch,
		issue: same?.issue,
		typedAt: same?.typedAt,
		activeAt: hub.store.now(),
		openedAt: agent.opened_at,
		sends: previous?.sends ?? [],
		conn,
		lostAt: 0,
		catalog: hub.catalogPayload(device.member_id),
		welcomed: "",
	};
	const before = previous ? hub.joined(previous) : [];
	hub.live.set(agent.id, conversation);
	const replaced = previous?.conn;
	if (replaced) {
		// Its closing is not this conversation going away.
		replaced.conversation = undefined;
		hub.close(replaced, same ? 1000 : CLOSE.replaced);
	}

	conn.stage = "live";
	conn.conversation = conversation;
	clearTimeout(conn.timer);
	hub.send(conn, hub.welcomeFrame(conversation));
	hub.send(conn, hub.devicesFrame(device.member_id));
	hub.send(conn, hub.catalogFrame(conversation.catalog));
	hub.sendPresenceTo(conversation);
	for (const row of openSends(db, device.member_id, agent.id)) hub.send(conn, receiptOf(row));
	hub.send(conn, { t: "landed", items: landed(db, device.member_id, hub.store.now()) });
	hub.markPresence([...before, ...hub.joined(conversation)]);
	hub.route();
}
