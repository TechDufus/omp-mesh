import {
	CLOCK_SKEW_MS,
	CLOSE,
	type ClientFrame,
	type ClientFrameOf,
	type DeliveryState,
	type ErrorCode,
	fitsFrame,
	MAX_OPEN_BYTES,
	MAX_OPEN_CODES,
	MAX_OPEN_MESSAGES,
	MEMBER_SENDS_PER_MINUTE,
	MESSAGE_TTL_MS,
	MINUTE,
	OPEN_ANYONE_PER_PROJECT,
	OPEN_ANYONE_TOTAL,
	parseAddress,
	PEER_MAIL_PREFIX,
	PEER_MAIL_V2_PREFIX,
	peerRecipients,
	type SendEnvelope,
	SENDS_PER_MINUTE,
	sha256,
	verifyStatement,
} from "@omp-mesh/protocol";
import type { Conn, Conversation, Hub } from "./hub";
import { issueText } from "./hub";
import { automatic, handleInbox, syncInbox } from "./inbox";
import { changedMail, syncMail } from "./mail";
import { ack, deliveryById, envelopeOf, openLoad, receiptOf, take, takeHeld, withdrawOffers } from "./store/deliveries";
import { audit, createCode, deviceByKey, isOnProject, memberByName, projectByName, remotesOf, settleVouched, shareProject, splitProjects } from "./store/directory";

export function handle(hub: Hub, conn: Conn, conversation: Conversation, frame: ClientFrame): void {
	const db = hub.store.db;
	switch (frame.t) {
		case "send":
			return send(hub, conn, conversation, frame.envelope, frame.auto === true);
		case "usage":
			return usage(hub, conn, conversation, frame);
		case "query":
			for (const id of frame.ids) {
				const row = deliveryById(db, id);
				hub.send(conn, row && row.from_agent === conversation.agentId ? receiptOf(row) : { t: "receipt", id, state: "unknown" });
			}
			return;
		case "inbox":
		case "preview":
		case "decide":
		case "policy":
		case "revoke":
			return handleInbox(hub, conn, conversation, frame);
		case "take": {
			const row = hub.commit((fx, now) => {
				const item = deliveryById(db, frame.delivery);
				if (!item) return;
				const accepted = conversation.accepted.get(frame.delivery) === frame.attempt;
				if (!accepted && !automatic(db, item, conversation)) return;
				const granted = take(db, fx, conversation, frame, now, item);
				if (!granted && accepted) conversation.accepted.delete(frame.delivery);
				return granted && { granted, now };
			});
			if (!row) hub.send(conn, { t: "gone", delivery: frame.delivery });
			else {
				const age_s = Math.floor((row.now - row.granted.accepted_at) / 1000);
				hub.send(conn, { t: "grant", delivery: frame.delivery, attempt: frame.attempt, envelope: envelopeOf(db, row.granted), age_s, may_run: frame.run });
			}
			// Room for the next offer.
			return hub.route();
		}
		case "take_held": {
			if (!conversation.vouched || conversation.policy.own === "queue") return;
			const { rows, now } = hub.commit((fx, now) => ({ rows: takeHeld(db, fx, conversation, hub.declaredIds(conversation), frame.max_bytes, id => hub.ended(id, now), now), now }));
			for (const row of rows) {
				const age_s = Math.floor((now - row.accepted_at) / 1000);
				hub.send(conn, { t: "grant", delivery: row.envelope_id, attempt: row.attempt, envelope: envelopeOf(db, row), age_s, may_run: false });
			}
			return;
		}
		case "ack": {
			if (conversation.accepted.get(frame.delivery) === frame.attempt && frame.state !== "queued") conversation.accepted.delete(frame.delivery);
			hub.commit((fx, now) => ack(db, fx, conversation, frame, now));
			const refused = frame.state === "refused" ? deliveryById(db, frame.delivery) : undefined;
			if (refused?.state === "refused" && refused.device_id === conversation.deviceId) {
				hub.log(`${conversation.address} refused a message from ${refused.from_address}: ${refused.reason ?? "no reason given"}`);
			}
			return hub.route();
		}
		case "status":
			status(hub, conversation, frame);
			// Tells the plugin that everything its earlier frames caused has been sent.
			return hub.send(conn, { t: "pong" });
		case "projects":
			return projects(hub, conn, conversation, frame);
		case "invite":
			return invite(hub, conn, conversation);
		case "certify":
			return certify(hub, conn, conversation, frame);
		case "retire":
		case "bye":
			hub.leave(conversation, frame.t);
			return hub.close(conn, CLOSE.done);
		default:
			// Out of place after `hello`: answered and ignored.
			hub.send(conn, { t: "error", code: "bad_frame" });
	}
}

function usage(hub: Hub, conn: Conn, conversation: Conversation, frame: ClientFrameOf<"usage">): void {
	const { instance, seq } = frame;
	// A machine that does not count as the person's own yet says nothing about them.
	if (!conversation.vouched) return hub.send(conn, { t: "error", id: instance, code: "unvouched" });
	hub.meter.batch(conversation.deviceId, conversation.memberId, frame, mine => {
		if (mine) return hub.send(conn, { t: "usage_ok", instance, seq });
		hub.log(`${conversation.address} sent numbers as another machine's process`);
		hub.send(conn, { t: "error", id: instance, code: "forbidden" });
	});
}

/** What a reply closed, for the numbers. */
interface Reply {
	sender: string;
	project: string;
	took_ms: number;
	/** A side turn answered the message. */
	side: boolean;
}

type Accepted = { error: ErrorCode } | { state: DeliveryState; stored: false } | { state: DeliveryState; stored: true; to: string | null; project: string; reply?: Reply };

/** Counts a send the relay turned down, unless its conversation is held and so reports nothing. */
function turnedDown(hub: Hub, conversation: Conversation, envelope: SendEnvelope, code: ErrorCode): void {
	if (!conversation.vouched || conversation.private) return;
	const limit = code === "rate_limited" || code === "too_many_open" || code === "question_open";
	const project = conversation.joined.includes(envelope.project) ? hub.meter.projectIds([envelope.project]) : [];
	hub.meter.count(conversation.memberId, project, limit ? { limits: 1 } : { refused: 1 });
}

function send(hub: Hub, conn: Conn, conversation: Conversation, envelope: SendEnvelope, auto: boolean): void {
	const now = hub.store.now();
	const fail = (code: ErrorCode) => {
		hub.log(`${conversation.address}: a send to ${envelope.to} was refused (${code})`);
		turnedDown(hub, conversation, envelope, code);
		hub.send(conn, { t: "error", id: envelope.id, code });
	};

	while (conversation.sends.length > 0 && conversation.sends[0] <= now - MINUTE) conversation.sends.shift();
	let member = hub.memberSends.get(conversation.memberId);
	if (!member) hub.memberSends.set(conversation.memberId, (member = []));
	while (member.length > 0 && member[0] <= now - MINUTE) member.shift();
	// When the oldest send that counts against a full window drops out of it.
	const free = Math.max(
		conversation.sends.length >= SENDS_PER_MINUTE ? conversation.sends[0] + MINUTE : 0,
		member.length >= MEMBER_SENDS_PER_MINUTE ? member[0] + MINUTE : 0,
	);
	if (free > 0) {
		// A flood must not fill the log as well.
		if (now - conversation.limitLoggedAt >= MINUTE) {
			conversation.limitLoggedAt = now;
			hub.log(`${conversation.address} is over the send limit`);
		}
		turnedDown(hub, conversation, envelope, "rate_limited");
		return hub.send(conn, { t: "error", id: envelope.id, code: "rate_limited", retry_after_ms: free - now });
	}
	conversation.sends.push(now);
	member.push(now);
	conversation.activeAt = now;

	if (!conversation.vouched) return fail("unvouched");
	if (envelope.from !== conversation.address) return fail("forbidden");
	const signed = verifyStatement(
		conversation.deviceKey,
		["message", hub.key.publicKey, envelope.id, envelope.kind, envelope.from, envelope.to, envelope.project, envelope.body, envelope.reply_to ?? "", envelope.hops, envelope.sent_at],
		envelope.sig,
	);
	if (!signed) return fail("unauthorized");
	if (Math.abs(envelope.sent_at - now) > CLOCK_SKEW_MS) return fail("clock");

	const result = hub.store.tx(at => accept(hub, conversation, envelope, at));
	if ("error" in result) return fail(result.error);
	if (!result.stored) return hub.send(conn, { t: "accepted", id: envelope.id, state: result.state });
	// Only between different people, and nothing of a held conversation.
	if (!conversation.private && result.to !== conversation.memberId) {
		hub.meter.count(conversation.memberId, [result.project], { sent: 1 });
		const { reply } = result;
		if (reply) hub.meter.replied(reply.sender, conversation.memberId, reply.project, reply.took_ms, auto || reply.side);
	}
	const row = deliveryById(hub.store.db, envelope.id);
	const offers = row && hub.offerPending([row]);
	hub.send(conn, { t: "accepted", id: envelope.id, state: deliveryById(hub.store.db, envelope.id)?.state ?? "pending" });
	offers?.();
	if (result.to) syncInbox(hub, [...hub.live.values()].filter(c => c.memberId === result.to && c.conn && c.vouched));
}

interface Target {
	toMember: string | null;
	anyone: boolean;
	wantAgent: string | null;
	projectId: string;
	recipients?: string[];
}

/**
 * Whether this answers a question that conversation asked anyone on a project, for which this person was picked and is
 * still on it. That is the one way to write to somebody who shares no project with you.
 */
function answersAnyone(hub: Hub, agentId: string, memberId: string, question: string | undefined, now: number): boolean {
	return (
		question !== undefined &&
		hub.store.db
			.query(
				`SELECT 1 FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id
				 JOIN access p ON p.project_id = d.project_id AND p.member_id = d.to_member
				 WHERE e.id = ? AND e.from_agent = ? AND d.to_member = ? AND d.anyone = 1 AND e.answered_at IS NULL AND e.expires_at > ?
				 AND d.state NOT IN ('pending','refused','expired')`,
			)
			.get(question, agentId, memberId, now) !== null
	);
}

/** Who an address means for this sender. What does not exist and what they may not use are the same answer. */
function resolve(hub: Hub, conversation: Conversation, envelope: SendEnvelope, now: number): Target | ErrorCode {
	const db = hub.store.db;
	const address = parseAddress(envelope.to);
	if (!address) return "bad_frame";
	if (address.kind !== "conversation" && address.project !== envelope.project) return "bad_frame";
	const project = projectByName(db, envelope.project);
	if (!project) return "not_found";
	const onIt = isOnProject(db, conversation.memberId, project.id);
	const visible = !project.hidden || onIt;

	const direct = envelope.body.startsWith(PEER_MAIL_V2_PREFIX);
	const sealed = envelope.body.startsWith(PEER_MAIL_PREFIX);
	if (address.kind === "anyone") {
		if (!conversation.legacy || !visible || sealed || direct) return "not_found";
		const open = db
			.query<{ here: number; total: number }, [string, string, number]>(
				`SELECT count(*) FILTER (WHERE d.project_id = ?1) AS here, count(*) AS total FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id
				 WHERE e.from_agent = ?2 AND d.anyone = 1 AND e.answered_at IS NULL AND e.expires_at > ?3 AND d.state <> 'refused'`,
			)
			.get(project.id, conversation.agentId, now);
		if (open && (open.here >= OPEN_ANYONE_PER_PROJECT || open.total >= OPEN_ANYONE_TOTAL)) return "question_open";
		return { toMember: null, anyone: true, wantAgent: null, projectId: project.id };
	}

	const member = memberByName(db, address.member);
	if (!member) return "not_found";
	if (member.id !== conversation.memberId) {
		if (direct || !conversation.legacy) {
			const mail = conversation.mail;
			if (!mail || conversation.private || !mail.projects.includes(project.name) || !onIt || !isOnProject(db, member.id, project.id)) return "not_found";
			if (envelope.kind !== "message" || envelope.reply_to) return "forbidden";
			const recipients = peerRecipients(envelope.body);
			const peer = mail.directory.get(project.name)?.get(member.id);
			if (!recipients || !peer || !recipients.every(id => peer.devices.some(device => device.id === id))) return "not_found";
			let wantAgent: string | null = null;
			if (address.kind === "conversation") {
				if (recipients.length !== 1) return "not_found";
				const agent = db
					.query<{ id: string }, [string, string, string]>("SELECT id FROM agents WHERE member_id = ? AND handle = ? AND device_id = ? AND retired_at IS NULL")
					.get(member.id, `${address.device}.${address.n}`, recipients[0]);
				if (!agent) return "not_found";
				wantAgent = agent.id;
			}
			return { toMember: member.id, anyone: false, wantAgent, projectId: project.id, recipients };
		}
		if (sealed && (!onIt || !conversation.declared.includes(project.name) || !isOnProject(db, member.id, project.id))) return "not_found";
	}
	if (address.kind === "person") {
		if (!onIt || !isOnProject(db, member.id, project.id)) return "not_found";
		return { toMember: member.id, anyone: false, wantAgent: null, projectId: project.id };
	}

	const agent = db
		.query<{ id: string }, [string, string]>("SELECT a.id FROM agents a JOIN devices d ON d.id = a.device_id WHERE a.member_id = ? AND a.handle = ? AND d.vouched = 1")
		.get(member.id, `${address.device}.${address.n}`);
	if (!agent || agent.id === conversation.agentId) return "not_found";
	const shared = visible && (member.id === conversation.memberId || shareProject(db, conversation.memberId, member.id));
	if (!shared && !answersAnyone(hub, agent.id, conversation.memberId, envelope.reply_to, now)) return "not_found";
	return { toMember: member.id, anyone: false, wantAgent: agent.id, projectId: project.id };
}

/** Where the sender works, as the recipient is told it. A hidden project is named only when the message is for it. */
function senderProject(hub: Hub, conversation: Conversation, destination: string): string {
	if (conversation.declared.includes(destination)) return destination;
	const { joined, visiting } = splitProjects(hub.store.db, conversation.memberId, conversation.declared);
	return [...joined, ...visiting].find(name => !projectByName(hub.store.db, name)?.hidden) ?? destination;
}

function accept(hub: Hub, conversation: Conversation, envelope: SendEnvelope, now: number): Accepted {
	const db = hub.store.db;
	// The time of signing is left out, so a sender may sign a retry anew.
	const fingerprint = sha256(JSON.stringify([envelope.kind, envelope.to, envelope.project, envelope.body, envelope.reply_to ?? "", envelope.hops]));
	const known = db.query<{ from_agent: string; fingerprint: string }, [string]>("SELECT from_agent, fingerprint FROM envelopes WHERE id = ?").get(envelope.id);
	if (known) {
		// Erased, only the sender's own id is left to go by.
		if (known.from_agent !== conversation.agentId || (known.fingerprint !== fingerprint && known.fingerprint !== "")) return { error: "id_conflict" };
		return { state: deliveryById(db, envelope.id)?.state ?? "unknown", stored: false };
	}

	const target = resolve(hub, conversation, envelope, now);
	if (typeof target === "string") return { error: target };
	// The recipient gets all of it in one grant frame, which has the same limit as the send.
	if (!fitsFrame(envelope)) return { error: "frame_too_large" };
	const bytes = Buffer.byteLength(envelope.body);
	const load = openLoad(db, conversation.memberId);
	if (load.count >= MAX_OPEN_MESSAGES || load.bytes + bytes > MAX_OPEN_BYTES) return { error: "too_many_open" };
	const fromProject = senderProject(hub, conversation, envelope.project);
	const onProject = isOnProject(db, conversation.memberId, target.projectId);
	const expires = (target.recipients ? Math.min(now, envelope.sent_at) : now) + MESSAGE_TTL_MS;

	db.query(
		`INSERT INTO envelopes(id, from_member, from_agent, from_device, from_address, from_project, on_project, issue, kind, to_text, project, body,
		 reply_to, hops, sent_at, sig, fingerprint, accepted_at, expires_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		envelope.id,
		conversation.memberId,
		conversation.agentId,
		conversation.deviceId,
		conversation.address,
		fromProject,
		onProject ? 1 : 0,
		conversation.issue ? issueText(conversation.issue) : null,
		envelope.kind,
		envelope.to,
		envelope.project,
		envelope.body,
		envelope.reply_to ?? null,
		envelope.hops,
		envelope.sent_at,
		envelope.sig,
		fingerprint,
		now,
		expires,
	);
	db.query("INSERT INTO deliveries(envelope_id, from_member, from_agent, bytes, to_member, anyone, project_id, want_agent, state, expires_at, mail_to) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)").run(
		envelope.id,
		conversation.memberId,
		conversation.agentId,
		bytes,
		target.toMember,
		target.anyone ? 1 : 0,
		target.projectId,
		target.wantAgent,
		expires,
		target.recipients ? JSON.stringify(target.recipients) : null,
	);
	// A reply closes the question it answers; a progress note does not.
	let reply: Reply | undefined;
	if (envelope.reply_to && envelope.kind === "message" && target.toMember) {
		const closed = db
			.query(
				`UPDATE envelopes SET answered_at = ?1 WHERE id = ?2 AND from_member = ?3 AND answered_at IS NULL
				 AND EXISTS(SELECT 1 FROM deliveries d WHERE d.envelope_id = envelopes.id AND d.to_member = ?4 AND d.state <> 'pending')`,
			)
			.run(now, envelope.reply_to, target.toMember, conversation.memberId);
		if (closed.changes > 0) {
			const asked = db
				.query<{ accepted_at: number; side_answered: number; project_id: string }, [string]>(
					"SELECT e.accepted_at, d.side_answered, d.project_id FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id WHERE e.id = ?",
				)
				.get(envelope.reply_to);
			if (asked) reply = { sender: target.toMember, project: asked.project_id, took_ms: now - asked.accepted_at, side: asked.side_answered === 1 };
		}
	}
	return { state: "pending", stored: true, to: target.toMember, project: target.projectId, reply };
}

/** How far the time of a file that is changed again and again may be off for the others. */
const WORK_AGE_MS = 5 * MINUTE;

function status(hub: Hub, conversation: Conversation, frame: ClientFrameOf<"status">): void {
	const db = hub.store.db;
	const now = hub.store.now();
	const listed = new Set(
		frame.issue || frame.work?.length
			? conversation.declared.flatMap(name => {
					const project = projectByName(db, name);
					return project ? remotesOf(db, project.id) : [];
				})
			: [],
	);
	const issue = frame.issue && listed.has(frame.issue.repo) ? frame.issue : undefined;
	const work = (frame.work ?? []).filter(({ repo }) => listed.has(repo)).map(({ since_s, ...item }) => ({ ...item, since: now - since_s * 1000 }));
	const named = (items: Conversation["work"]) => JSON.stringify(items.map(({ since: _since, ...item }) => item));
	const wasReady = conversation.state === "idle" && !conversation.private;
	const changed =
		conversation.state !== frame.state ||
		(!!conversation.mail && conversation.private !== (frame.private === true)) ||
		conversation.branch !== frame.branch ||
		(conversation.issue && issueText(conversation.issue)) !== (issue && issueText(issue));
	// How long ago shifts by a second with every status. The others count on from the time they were told, so the same file
	// changed again is news once that time is minutes off.
	const worked = named(conversation.work) !== named(work) || work.some(({ since }, n) => since - conversation.work[n].since >= WORK_AGE_MS);
	if (conversation.state !== frame.state) conversation.stateSince = now;
	if (changed || worked) conversation.work = work;
	conversation.state = frame.state;
	conversation.branch = frame.branch;
	conversation.issue = issue;
	if (frame.typed_ago_s !== undefined) conversation.typedAt = now - frame.typed_ago_s * 1000;
	conversation.activeAt = now;
	conversation.private = frame.private === true;
	if (changed) hub.markPresence(hub.joined(conversation));
	else if (worked) hub.markPresence(hub.joined(conversation), conversation.memberId);
	if (conversation.mail && conversation.vouched && wasReady !== (conversation.state === "idle" && !conversation.private)) {
		if (wasReady) hub.commit((fx, at) => withdrawOffers(db, fx, conversation, hub.declaredIds(conversation), at));
		hub.route();
	}
	if (conversation.private || !conversation.vouched) return;
	hub.meter.heartbeat(conversation, frame.state === "busy", frame.typed_ago_s);
	if (changed && issue) sameIssue(hub, conversation, issueText(issue));
}

/** Two people on one issue: detected for both. */
function sameIssue(hub: Hub, conversation: Conversation, issue: string): void {
	for (const other of hub.live.values()) {
		if (other.memberId === conversation.memberId || other.private || !other.vouched || !other.issue || issueText(other.issue) !== issue) continue;
		hub.meter.sameIssue(conversation, issue);
		hub.meter.sameIssue(other, issue);
	}
}

function projects(hub: Hub, conn: Conn, conversation: Conversation, frame: ClientFrameOf<"projects">): void {
	const before = conversation.joined;
	conversation.declared = [...new Set(frame.names)];
	if (conversation.mail) conversation.mail.projects = frame.mail_projects ?? [];
	hub.commit((fx, now) => withdrawOffers(hub.store.db, fx, conversation, hub.declaredIds(conversation), now));
	hub.send(conn, hub.welcomeFrame(conversation));
	syncMail(hub, conversation);
	if (conversation.vouched) syncInbox(hub, [conversation]);
	hub.sendPresenceTo(conversation);
	hub.markPresence([...before, ...hub.joined(conversation)]);
	hub.route();
}

function invite(hub: Hub, conn: Conn, conversation: Conversation): void {
	const db = hub.store.db;
	// A code is how a machine gets in; one that is not in itself makes none.
	if (!conversation.vouched) return hub.send(conn, { t: "error", code: "unvouched" });
	const reply = hub.store.tx(now => {
		const open = db
			.query<{ n: number; first: number | null }, [string, number]>("SELECT count(*) AS n, min(expires_at) AS first FROM enroll_codes WHERE member_id = ? AND device_id IS NULL AND expires_at > ?")
			.get(conversation.memberId, now);
		if (open?.first && open.n >= MAX_OPEN_CODES) return { retry_after_ms: open.first - now };
		const { id, secret } = createCode(db, conversation.memberId, { device: conversation.deviceId }, now);
		audit(db, now, conversation.deviceId, "invite", id);
		return { id, secret };
	});
	if ("retry_after_ms" in reply) return hub.send(conn, { t: "error", code: "rate_limited", retry_after_ms: reply.retry_after_ms });
	hub.log(`${conversation.address} made a join code`);
	hub.send(conn, { t: "code", ...reply });
}

function certify(hub: Hub, conn: Conn, conversation: Conversation, frame: ClientFrameOf<"certify">): void {
	const db = hub.store.db;
	const about = deviceByKey(db, frame.about);
	const valid =
		about &&
		about.member_id === conversation.memberId &&
		about.revoked_at === null &&
		about.key !== conversation.deviceKey &&
		verifyStatement(conversation.deviceKey, ["device", hub.key.publicKey, conversation.member, frame.about], frame.sig);
	if (!about || !valid) return hub.send(conn, { t: "error", code: "forbidden" });
	hub.store.tx(now => {
		const added = db.query("INSERT OR IGNORE INTO device_certs(device_id, by_key, sig, created_at) VALUES(?, ?, ?, ?)").run(about.id, conversation.deviceKey, frame.sig, now);
		db.query("UPDATE devices SET vouch_code = NULL, vouch_mac = NULL WHERE id = ?").run(about.id);
		audit(db, now, conversation.deviceId, "certify", about.id);
		// Counts only when the signer counts itself; its statement is kept until then.
		settleVouched(db, conversation.memberId);
		if (added.changes && conversation.vouched) changedMail(db, conversation.memberId, now);
	});
	hub.log(`${conversation.address} vouched for ${conversation.member}'s ${about.name}`);
	hub.pushDevices(conversation.memberId, conn);
	hub.admit(conversation.memberId);
}
