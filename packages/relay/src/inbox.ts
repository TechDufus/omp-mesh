import type { Database } from "bun:sqlite";
import { type ClientFrameOf, MESSAGE_TTL_MS, type RelayFrameOf } from "@omp-mesh/protocol";
import type { Conn, Conversation, Hub } from "./hub";
import { receivesMail, addressedMail } from "./mail";
import {
	cancel, type Candidate, comesWithPrompt, type DeliveryRow, deliveryById, envelopeOf, inboxRows, mailHeads, offer, release, wakeExpired, withdrawConsent,
} from "./store/deliveries";
import { isOnProject, memberByName, projectByName } from "./store/directory";

type Request = ClientFrameOf<"inbox" | "preview" | "decide" | "revoke" | "policy">;
type Result = RelayFrameOf<"decision">["result"];
type Inbox = RelayFrameOf<"inbox">;
export type Policy = Pick<Inbox, "own" | "others">;
const PAGE = 50;

/** Only the recipient's authenticated device can change its settings. Old sessions on it obey them too. */
export function devicePolicy(db: Database, id: string): Policy {
	return db.query<Policy, [string]>("SELECT inbox_own AS own, inbox_others AS others FROM devices WHERE id = ?").get(id)!;
}

/** Automatic offers and takes consult the same current allowance, never a client's cached copy. */
export function automatic(db: Database, row: Candidate, c: Conversation): boolean {
	if (row.from_member === c.memberId) return c.policy.own === "automatic";
	if (row.mail_to === null) return c.legacy;
	if (!c.inbox || c.policy.others === "queue") return false;
	return c.policy.others === "automatic" || !!db.query("SELECT 1 FROM wake_allowances WHERE recipient = ? AND sender = ? AND project_id = ?")
		.get(c.memberId, row.from_member, row.project_id);
}

/** A human read never reserves an offer, changes a receipt, or claims a wake. */
function visible(hub: Hub, row: DeliveryRow, c: Conversation, now: number, projects?: Set<string>): boolean {
	if (row.to_member !== c.memberId || row.erased || row.expires_at <= now || row.from_agent === c.agentId) return false;
	if (row.state !== "pending" && row.state !== "held" && !(row.state === "expired" && row.wake_timeout)) return false;
	if (row.from_member === c.memberId) {
		return c.policy.own === "queue" && comesWithPrompt(row, c, projects ?? hub.declaredIds(c), id => hub.ended(id, now));
	}
	if (!row.mail_to || row.sent_at + MESSAGE_TTL_MS <= now || !addressedMail(row, c)) return false;
	const db = hub.store.db;
	return isOnProject(db, c.memberId, row.project_id) && isOnProject(db, row.from_member, row.project_id)
		&& (wakeExpired(row, now) || !automatic(db, row, c));
}

function page(hub: Hub, c: Conversation, rows: readonly DeliveryRow[], now: number, query?: ClientFrameOf<"inbox">): Inbox {
	const items: Inbox["items"] = [];
	let count = 0;
	let projects: Set<string> | undefined;
	for (const row of rows) {
		if (row.from_member === c.memberId && c.policy.own === "queue") projects ??= hub.declaredIds(c);
		if (!visible(hub, row, c, now, projects)) continue;
		if (query && count >= query.offset && items.length < PAGE) {
			items.push({ delivery: row.envelope_id, from: row.from_address, project: row.project, sent_at: row.sent_at, expired: wakeExpired(row, now) });
		}
		count++;
	}
	const allowances = query ? hub.store.db.query<Inbox["allowances"][number], [string, number, number]>(
		`SELECT m.name AS member, p.name AS project FROM wake_allowances a JOIN members m ON m.id = a.sender
		 JOIN projects p ON p.id = a.project_id WHERE a.recipient = ? ORDER BY p.name, m.name LIMIT ? OFFSET ?`,
	).all(c.memberId, PAGE + 1, query.offset) : [];
	const more_allowances = allowances.length > PAGE;
	if (more_allowances) allowances.pop();
	return { t: "inbox", request: query?.request, ...c.policy, count, items, allowances, more_allowances };
}

/** A count, not a stream of previews. Only fetch queue metadata for connected readers. */
export function syncInbox(hub: Hub, listening: readonly Conversation[]): void {
	const readers = listening.filter(c => c.inbox);
	if (!readers.length) return;
	const now = hub.store.now();
	const rows = inboxRows(hub.store.db, [...new Set(readers.map(c => c.memberId))], now);
	const byMember = Map.groupBy(rows, row => row.to_member);
	for (const c of readers) {
		const frame = page(hub, c, byMember.get(c.memberId) ?? [], now);
		const summary = `${frame.count} ${frame.own} ${frame.others}`;
		if (c.inboxSummary === summary) continue;
		c.inboxSummary = summary;
		hub.sendTo(c.agentId, frame);
	}
}

function decide(hub: Hub, c: Conversation, frame: ClientFrameOf<"decide">): Result {
	const db = hub.store.db;
	const result = hub.commit((fx, now) => {
		const row = deliveryById(db, frame.delivery);
		if (!row || !visible(hub, row, c, now)) return "unavailable";
		if (wakeExpired(row, now)) return "expired";
		if (frame.action === "dismiss") {
			cancel(db, fx, row);
			return "ok";
		}
		if (frame.action === "allow" && !row.mail_to) return "unavailable";
		if (!receivesMail(row, c) || (row.mail_to && !mailHeads(db, row.from_member, now).has(row.envelope_id))) return "busy";
		if (row.state === "held" && !release(db, row.envelope_id, now)) return "busy";
		const attempt = offer(db, row.envelope_id, c, now);
		if (attempt === undefined) return "busy";
		if (frame.action === "allow") {
			db.query("INSERT OR IGNORE INTO wake_allowances(recipient, sender, project_id) VALUES (?, ?, ?)").run(c.memberId, row.from_member, row.project_id);
		}
		return { row, attempt, now };
	});
	if (typeof result === "string") return result;
	c.accepted.set(frame.delivery, result.attempt);
	hub.sendOffer(result.row, c, result.attempt, result.now, true);
	return "ok";
}

export function handleInbox(hub: Hub, conn: Conn, c: Conversation, frame: Request): void {
	const db = hub.store.db;
	const answer = (result: Result) => hub.send(conn, { t: "decision", request: frame.request, result });
	if (!c.inbox || !c.vouched) return answer("unavailable");
	const now = hub.store.now();
	switch (frame.t) {
		case "inbox":
			return hub.send(conn, page(hub, c, inboxRows(db, [c.memberId], now), now, frame));
		case "preview": {
			const row = deliveryById(db, frame.delivery);
			if (!row || !visible(hub, row, c, now)) return answer("unavailable");
			return hub.send(conn, { t: "preview", request: frame.request, envelope: envelopeOf(db, row) });
		}
		case "decide":
			answer(decide(hub, c, frame));
			break;
		case "policy":
			hub.commit((fx, at) => {
				db.query("UPDATE devices SET inbox_own = ?, inbox_others = ? WHERE id = ?").run(frame.own, frame.others, c.deviceId);
				for (const other of hub.live.values()) {
					if (other.deviceId !== c.deviceId) continue;
					other.policy = { own: frame.own, others: frame.others };
					withdrawConsent(db, fx, other.agentId, at, row => !automatic(db, row, other) && other.accepted.get(row.envelope_id) !== row.attempt);
				}
			});
			answer("ok");
			break;
		case "revoke": {
			const member = memberByName(db, frame.member);
			const project = projectByName(db, frame.project);
			if (!member || !project) return answer("unavailable");
			const removed = hub.commit((fx, at) => {
				if (!db.query("DELETE FROM wake_allowances WHERE recipient = ? AND sender = ? AND project_id = ?").run(c.memberId, member.id, project.id).changes) return false;
				for (const other of hub.live.values()) {
					if (other.memberId !== c.memberId || other.policy.others !== "ask") continue;
					withdrawConsent(db, fx, other.agentId, at, row => row.from_member === member.id && row.project_id === project.id && other.accepted.get(row.envelope_id) !== row.attempt);
				}
				return true;
			});
			answer(removed ? "ok" : "unavailable");
			break;
		}
	}
	hub.route();
}
