/**
 * The delivery state machine: every change of a delivery's state is one of these functions, each run inside a
 * {@link Store.tx}. They note in {@link Effects} who has to hear of it once the transaction has committed.
 */
import type { Database } from "bun:sqlite";
import {
	type ClientFrameOf,
	type DeliveryState,
	type Envelope,
	DAY,
	MAX_HELD_BYTES,
	MAX_HOPS,
	MAX_RUN_AGE_MS,
	MESSAGE_TTL_MS,
	MINUTE,
	OFFER_MS,
	PEER_MAIL_PREFIX,
	type Reason,
	type RelayFrameOf,
	RETENTION_MS,
	type Outcome,
	RUNS_PER_SENDER,
	RUNS_PER_SENDER_WINDOW_MS,
	RUNS_TOTAL,
	RUNS_TOTAL_WINDOW_MS,
	SETTLE_MS,
	type WaitWhy,
} from "@omp-mesh/protocol";
import type { Conversation } from "../hub";
import { receivesMail } from "../mail";
import { memberName } from "./directory";

export interface DeliveryRow {
	mail_to: string | null;
	/** Sealed between two people, including the older format without a recipient list. */
	sealed: number;
	/** A limit hold that the relay retries by itself. */
	rate: number;
	envelope_id: string;
	to_member: string | null;
	anyone: number;
	project_id: string;
	want_agent: string | null;
	agent_id: string | null;
	device_id: string | null;
	instance: string | null;
	attempt: number;
	state: DeliveryState;
	/** A definite timeout before handover, independent of whether preview remains available. */
	wake_timeout: number;
	was_held: number;
	/** A side turn answered it. */
	side_answered: number;
	/** 1 once its text is gone, a day after sending or by way of a backup: it can be handed to nobody. */
	erased: number;
	reason: Reason | null;
	deadline: number | null;
	passed_agent: string | null;
	expires_at: number;
	bytes: number;
	/** Since when it has waited at the relay; null when it never did, or was released since. */
	held_at: number | null;
	/** Its person let it in past the count of replies in a row, and, from somebody else, past its age. */
	released: number;
	from_member: string;
	from_agent: string;
	from_device: string;
	from_address: string;
	from_project: string;
	on_project: number;
	issue: string | null;
	kind: Envelope["kind"];
	to_text: string;
	project: string;
	reply_to: string | null;
	sent_at: number;
	hops: number;
	accepted_at: number;
	/** When it was sent, for one that must not come back to the machine it left; else null. */
	own_at: number | null;
}

/** What routing needs to know whether anyone can be offered a delivery. */
export interface Candidate {
	/** JSON list of the device ids in a signed direct mail header, null for other traffic. */
	mail_to: string | null;
	project: string | null;
	envelope_id: string;
	from_member: string;
	from_agent: string;
	to_member: string | null;
	anyone: number;
	project_id: string;
	want_agent: string | null;
	deadline: number | null;
	passed_agent: string | null;
	/** Null for legacy traffic between two people, whose envelope routing does not read. */
	from_device: string | null;
	own_at: number | null;
}

/** A conversation as it may hold a delivery. */
export interface Holder {
	agentId: string;
	deviceId: string;
	memberId: string;
	instance: string;
	openedAt: number;
}

export class Effects {
	/** Envelopes whose sender is told of their new state. */
	readonly receipts = new Set<string>();
	/** Offers to forget and sealed grants to stop opening. */
	readonly gone: { agentId: string; delivery: string }[] = [];
	/** People one of whose conversations took a message. */
	readonly landed = new Set<string>();
	/** Messages that started to wait, for the log. */
	readonly waits: string[] = [];
	/** What happened that the numbers count, noted once. */
	readonly counted: Counted[] = [];
}

export type Counted =
	| { what: "held" | "expired" | "refused" | "limits"; member: string; project: string }
	| { what: "delivered"; sender: string; recipient: string; project: string };

/** Who a delivery is between, as the counting needs it. */
type Parties = Pick<DeliveryRow, "envelope_id" | "from_member" | "to_member" | "project_id">;

/** Sets `bit` of what was counted of a delivery; false when it was set already. */
function once(db: Database, id: string, bit: 1 | 2): boolean {
	return db.query("UPDATE deliveries SET metered = metered | ?1 WHERE envelope_id = ?2 AND metered & ?1 = 0").run(bit, id).changes > 0;
}

/** A message reached another person's conversation, or was answered by it. */
function reached(db: Database, fx: Effects, row: Parties): void {
	if (row.to_member && row.to_member !== row.from_member && once(db, row.envelope_id, 2)) {
		fx.counted.push({ what: "delivered", sender: row.from_member, recipient: row.to_member, project: row.project_id });
	}
}

/** Expired counts for the sender, of a message to somebody else. */
function expired(fx: Effects, row: Parties): void {
	if (row.to_member !== row.from_member) fx.counted.push({ what: "expired", member: row.from_member, project: row.project_id });
}

const TOLD: Record<DeliveryState, boolean> = {
	pending: false,
	offered: false,
	held: true,
	granted: false,
	unsure: true,
	recorded: true,
	answered: true,
	refused: true,
	expired: true,
	unconfirmed: true,
	unknown: false,
};

/**
 * When a message was sent that must not come back to the machine it left: one to a person's own agents, who have another
 * machine, and not to a conversation on the sending one. Null for every other.
 */
const OWN_AT = `CASE WHEN d.anyone = 0 AND d.to_member = d.from_member
	AND EXISTS(SELECT 1 FROM devices o WHERE o.member_id = d.from_member AND o.id <> e.from_device AND o.revoked_at IS NULL)
	AND NOT EXISTS(SELECT 1 FROM agents a WHERE a.id = d.want_agent AND a.device_id = e.from_device) THEN e.accepted_at END AS own_at`;

/** Only cross-account direct mail uses the older prefix as a seal. Match admission's case-sensitive startsWith. */
const SEALED = `(d.mail_to IS NOT NULL OR (d.anyone = 0 AND d.to_member <> d.from_member AND e.body GLOB '${PEER_MAIL_PREFIX}*'))`;
/** The same test schedules retries and names the rule in receipts, waiting lists, logs and the console. */
export const RATE_HOLD = `CASE WHEN d.reason = 'limit' AND d.side_answered = 0 AND (d.to_member = d.from_member OR ${SEALED}) THEN 1 ELSE 0 END`;

/** No body: whoever hands one over loads it by id. The fingerprint comes before it in the row and is erased with it. */
const SELECT = `SELECT d.envelope_id, d.mail_to, d.to_member, d.anyone, d.project_id, d.want_agent, d.agent_id, d.device_id, d.instance, d.attempt,
	d.state, d.was_held, d.side_answered, e.fingerprint = '' AS erased, d.reason, d.deadline, d.passed_agent, d.expires_at, d.bytes, d.held_at, d.released, d.from_member, d.from_agent, e.from_device, e.from_address,
	e.from_project, e.on_project, e.issue, e.kind, e.to_text, e.project, e.reply_to, e.hops, e.sent_at, e.accepted_at, d.wake_timeout,
	${OWN_AT}, CASE WHEN ${SEALED} THEN 1 ELSE 0 END AS sealed, ${RATE_HOLD} AS rate
	FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id`;
const OPEN_STATES = "'pending','offered','held','granted','unsure'";
const OPEN = `d.state IN (${OPEN_STATES})`;
// For addressed mail both clocks start at the earlier of signature and admission.
const WAKE_BEFORE_EXPIRY = MESSAGE_TTL_MS - MAX_RUN_AGE_MS;
/** How long until a message is offered again that a plugin gave back for a limit set there. */
const RATE_RETRY_MS = MINUTE;
/** Most grants one prompt yields, however small the messages: they all go down one socket at once. */
const MAX_HELD_GRANTS = 256;

export function deliveryById(db: Database, id: string): DeliveryRow | undefined {
	return db.query<DeliveryRow, [string]>(`${SELECT} WHERE d.envelope_id = ?`).get(id) ?? undefined;
}

function rows(db: Database, where: string, ...params: (string | number)[]): DeliveryRow[] {
	return db.query<DeliveryRow, (string | number)[]>(`${SELECT} WHERE ${where} ORDER BY e.accepted_at, e.rowid`).all(...params);
}

/** Metadata only. Device, conversation, policy and current access are checked separately for each reader. */
export function inboxRows(db: Database, members: readonly string[], now: number): DeliveryRow[] {
	return rows(db, `d.to_member IN (${members.map(() => "?").join(",")}) AND d.expires_at > ?
		AND (d.state IN ('pending','held') OR d.wake_timeout = 1) AND (d.mail_to IS NOT NULL OR d.to_member = d.from_member)
		AND e.fingerprint <> ''`, ...members, now);
}

/** Pending, unexpired deliveries that one of these members, or anyone, might get now; oldest first. */
export function candidates(db: Database, members: readonly string[], now: number): Candidate[] {
	return db
		.query<Candidate, (string | number)[]>(
			`SELECT d.envelope_id, d.mail_to, d.from_member, d.from_agent, d.to_member, d.anyone, d.project_id, d.want_agent, d.deadline, d.passed_agent, e.from_device, e.project,
			 ${OWN_AT} FROM deliveries d LEFT JOIN envelopes e ON (d.to_member = d.from_member OR d.mail_to IS NOT NULL) AND e.id = d.envelope_id
			 WHERE d.state = 'pending' AND d.expires_at > ? AND (d.mail_to IS NULL OR d.expires_at > ?)
			 AND (d.to_member IS NULL OR d.to_member IN (${members.map(() => "?").join(",")})) ORDER BY d.rowid`,
		)
		.all(now, now + WAKE_BEFORE_EXPIRY, ...members);
}

/**
 * Only the first open sealed message to each address can be offered. This includes a grant the
 * recipient is still opening, a retry and a grant left unsure by a disconnect. Look up one sender's
 * bounded open queue, not its history. Rowid breaks ties even when two sends share the same clock tick.
 */
export function mailHeads(db: Database, memberId: string, now: number): Set<string> {
	const heads = db.query<{ envelope_id: string }, [string, number]>(
		`SELECT envelope_id FROM deliveries WHERE rowid IN (
			SELECT min(rowid) FROM deliveries
			WHERE from_member = ? AND state IN (${OPEN_STATES}) AND mail_to IS NOT NULL AND expires_at > ?
			GROUP BY from_agent, project_id, to_member, want_agent
		)`,
	);
	const ids = new Set<string>();
	for (const row of heads.iterate(memberId, now)) ids.add(row.envelope_id);
	return ids;
}

/** How many offers each conversation has not answered yet. */
export function openOffers(db: Database): Map<string, number> {
	const counts = db.query<{ agent_id: string; n: number }, []>("SELECT agent_id, count(*) AS n FROM deliveries WHERE state = 'offered' GROUP BY agent_id").all();
	return new Map(counts.map(row => [row.agent_id, row.n]));
}

/** What one member has sent that is still under way. */
export function openLoad(db: Database, memberId: string): { count: number; bytes: number } {
	const load = db
		.query<{ count: number; bytes: number }, [string]>(`SELECT count(*) AS count, coalesce(sum(d.bytes), 0) AS bytes FROM deliveries d WHERE d.from_member = ? AND ${OPEN}`)
		.get(memberId);
	return load ?? { count: 0, bytes: 0 };
}

export function envelopeOf(db: Database, row: DeliveryRow): Envelope {
	const member = db.query<{ name: string }, [string]>("SELECT name FROM members WHERE id = ?").get(row.from_member)?.name ?? "";
	const content = db.query<{ body: string; sig: string }, [string]>("SELECT sig, body FROM envelopes WHERE id = ?").get(row.envelope_id);
	if (!content) throw new Error("the envelope of a delivery is gone");
	return {
		id: row.envelope_id,
		kind: row.kind,
		from: row.from_address,
		to: row.to_text,
		project: row.project,
		body: content.body,
		reply_to: row.reply_to ?? undefined,
		hops: row.hops,
		sent_at: row.sent_at,
		sig: content.sig,
		sender: { member, address: row.from_address, device: row.from_device, project: row.from_project, on_project: row.on_project === 1 },
		accepted_at: row.accepted_at,
		expires_at: row.expires_at,
	};
}

/**
 * Which rule holds a waiting message: the replies in a row, a rate that has room again in time, or something else. For
 * their own agents only a rate the person set on the machine it is for, which that machine counts (D56).
 */
export function whyWaits(row: Pick<DeliveryRow, "hops" | "released" | "rate" | "to_member" | "from_member">): WaitWhy {
	if (row.rate) return "rate";
	return row.to_member !== row.from_member && row.hops > MAX_HOPS && !row.released ? "replies" : "other";
}

/** A sealed exact address stays exact even when the conversation has ended. */
export function waitsFor(db: Database, row: Pick<DeliveryRow, "want_agent" | "to_member" | "to_text">, now: number, sealed: boolean): string {
	if (row.want_agent) {
		if (sealed) return row.to_text;
		const wanted = db
			.query<{ address: string }, [string, number]>(
				"SELECT m.name || '@' || a.handle AS address FROM agents a JOIN members m ON m.id = a.member_id WHERE a.id = ? AND a.retired_at IS NULL AND (a.offline_at IS NULL OR a.offline_at > ?)",
			)
			.get(row.want_agent, now);
		if (wanted) return wanted.address;
	}
	return memberName(db, row.to_member ?? "");
}

export function receiptOf(row: DeliveryRow): RelayFrameOf<"receipt"> {
	return {
		t: "receipt", id: row.envelope_id, state: row.state, reason: row.reason ?? undefined,
		why: row.state === "held" ? whyWaits(row) : undefined, timeout: row.wake_timeout === 1 || undefined,
	};
}

/**
 * On reconnect report open sends and, for their original lifetime, definite wake timeouts and abandoned restores.
 */
export function sendsToTell(db: Database, memberId: string, agentId: string, now: number): DeliveryRow[] {
	// Bound terminal results to one day even when the sender has a month of history.
	const which = `(${OPEN} OR (d.expires_at > ? AND (d.wake_timeout = 1 OR (d.state = 'unconfirmed' AND d.reason = 'restored'))))`;
	return rows(db, `d.from_member = ? AND d.from_agent = ? AND ${which}`, memberId, agentId, now);
}

/**
 * Whether a message would come back to the machine it left: the conversation was opened there afterwards, so it takes the
 * place of the one that wrote it.
 */
export function returnsHome({ from_device, own_at }: Pick<Candidate, "from_device" | "own_at">, { deviceId, openedAt }: Pick<Holder, "deviceId" | "openedAt">): boolean {
	return own_at !== null && deviceId === from_device && openedAt > own_at;
}

/** What decides in which conversation of its person a prompt brings a message in. */
type Place = Pick<DeliveryRow, "from_agent" | "from_device" | "own_at" | "project_id" | "want_agent">;

/** Whether a prompt in this conversation, which declares the projects with these ids, brings that in. */
export function comesWithPrompt(place: Place, holder: Pick<Holder, "agentId" | "deviceId" | "openedAt">, projects: ReadonlySet<string>, ended: (agentId: string) => boolean): boolean {
	const { from_agent, project_id, want_agent } = place;
	if (from_agent === holder.agentId) return false;
	return want_agent === holder.agentId || (projects.has(project_id) && (want_agent === null || ended(want_agent)) && !returnsHome(place, holder));
}

export type Held = Place &
	Pick<DeliveryRow, "envelope_id" | "from_member" | "from_address" | "accepted_at" | "hops" | "rate" | "released"> & { to_member: string };

/** The messages that wait at the relay for one of these members, oldest first. */
export function heldMessages(db: Database, members: readonly string[], now: number): Held[] {
	return db
		.query<Held, (string | number)[]>(
			`SELECT d.envelope_id, d.to_member, d.from_member, d.from_agent, e.from_device, e.from_address, e.accepted_at, e.hops, ${RATE_HOLD} AS rate, d.released,
			 d.project_id, d.want_agent, ${OWN_AT}
			 FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id
			 WHERE d.state = 'held' AND d.mail_to IS NULL AND d.to_member IN (${members.map(() => "?").join(",")}) AND d.expires_at > ? ORDER BY e.accepted_at, e.rowid`,
		)
		.all(...members, now);
}

/** Granted messages this device still has to settle. */
export function unsettled(db: Database, deviceId: string): { delivery: string; attempt: number }[] {
	return db.query<{ delivery: string; attempt: number }, [string]>("SELECT envelope_id AS delivery, attempt FROM deliveries WHERE device_id = ? AND state IN ('granted','unsure') ORDER BY expires_at LIMIT 256").all(deviceId);
}

/**
 * Moves to a state nothing moves out of by itself, or to `unsure`. What a side turn answered stays answered, whether
 * or not the text ever entered a conversation.
 */
function end(db: Database, fx: Effects, id: string, state: DeliveryState, reason: Reason | null): void {
	const row = db
		.query<Parties & { state: DeliveryState }, [DeliveryState, Reason | null, string]>(
			`UPDATE deliveries SET state = CASE WHEN side_answered AND ?1 IN ('expired','unconfirmed') THEN 'answered' ELSE ?1 END,
			 reason = ?2, deadline = NULL, passed_agent = NULL WHERE envelope_id = ?3 RETURNING state, envelope_id, from_member, to_member, project_id`,
		)
		.get(state, reason, id);
	if (!row) return;
	if (TOLD[row.state]) fx.receipts.add(id);
	if (row.state === "refused") fx.counted.push({ what: "refused", member: row.from_member, project: row.project_id });
	else if (row.state === "expired") expired(fx, row);
	else if (row.state === "recorded" || row.state === "answered") reached(db, fx, row);
}

/**
 * Takes a delivery away from whoever had it: back to `pending`, or to `held`, or `expired` when its time is up.
 * `passed` is a conversation that had its chance, so that others go first. What a side turn answered is never offered
 * again, which would answer it twice: it waits for the person.
 */
function back(db: Database, fx: Effects, row: DeliveryRow, now: number, to: { held?: Reason; passed?: string | null }): void {
	if (wakeExpired(row, now)) return timeout(db, fx, row, false);
	const held = to.held ?? (row.side_answered ? "waiting" : undefined);
	// Without its text, after a restore, there is nothing left to hand on.
	const state: DeliveryState =
		row.expires_at <= now ? (row.side_answered ? "answered" : "expired") : row.erased ? (row.side_answered ? "answered" : "unconfirmed") : held ? "held" : "pending";
	// A question for anyone that is free again has nobody chosen, and what one person released is not released for the next.
	db.query(
		`UPDATE deliveries SET state = ?1, reason = ?2, agent_id = NULL, device_id = NULL, instance = NULL, deadline = ?3, passed_agent = ?4,
		 to_member = CASE WHEN anyone = 1 AND ?1 = 'pending' THEN NULL ELSE to_member END,
		 released = CASE WHEN anyone = 1 AND ?1 = 'pending' THEN 0 ELSE released END,
		 held_at = CASE WHEN ?1 = 'held' THEN coalesce(held_at, ?6) ELSE held_at END
		 WHERE envelope_id = ?5`,
	).run(
		state,
		state === "held" ? (held ?? null) : null,
		state === "pending" && to.passed ? now + OFFER_MS : state === "held" && held === "limit" ? now + RATE_RETRY_MS : null,
		state === "pending" ? (to.passed ?? null) : null,
		row.envelope_id,
		now,
	);
	if (state === "expired") expired(fx, row);
	if (state !== "held") {
		if (TOLD[state]) fx.receipts.add(row.envelope_id);
		return;
	}
	const first = once(db, row.envelope_id, 1);
	// Its sender has the answer already; "it waits" would read as if there were none. Nor is a further try news to them.
	if (!row.side_answered && (first || held !== "limit")) fx.receipts.add(row.envelope_id);
	if (!row.to_member || !first) return;
	fx.waits.push(row.envelope_id);
	fx.counted.push({ what: "held", member: row.to_member, project: row.project_id });
	if (held === "limit") fx.counted.push({ what: "limits", member: row.to_member, project: row.project_id });
}

function withdraw(fx: Effects, row: DeliveryRow): void {
	if (row.agent_id && (row.state === "offered" || (row.sealed && (row.state === "granted" || row.state === "unsure")))) {
		fx.gone.push({ agentId: row.agent_id, delivery: row.envelope_id });
	}
}

/** Forget the holder too: neither a late acknowledgement nor removing that machine may undo this. */
function dismiss(db: Database, fx: Effects, row: DeliveryRow, state: DeliveryState, reason: Reason | null): void {
	withdraw(fx, row);
	end(db, fx, row.envelope_id, state, reason);
	db.query("UPDATE deliveries SET agent_id = NULL, device_id = NULL, instance = NULL WHERE envelope_id = ?").run(row.envelope_id);
}

export function wakeExpired(row: DeliveryRow, now: number): boolean {
	return row.mail_to !== null && !row.side_answered && Math.min(row.sent_at, row.accepted_at) <= now - MAX_RUN_AGE_MS;
}

/** Only before a grant or after the holder explicitly gave it back. No read receipt for a later preview. */
function timeout(db: Database, fx: Effects, row: DeliveryRow, outstanding = true): void {
	if (outstanding) withdraw(fx, row);
	end(db, fx, row.envelope_id, "expired", null);
	db.query("UPDATE deliveries SET wake_timeout = 1, agent_id = NULL, device_id = NULL, instance = NULL WHERE envelope_id = ?").run(row.envelope_id);
}

/** A sealed grant might already have reached omp. Never treat it as proof that nobody read the message. */
function invalidateMail(db: Database, fx: Effects, row: DeliveryRow, reason: Reason | null): void {
	const issued = row.state === "granted" || row.state === "unsure";
	dismiss(db, fx, row, issued ? "unconfirmed" : "refused", reason);
	if (issued && row.to_member) fx.landed.add(row.to_member);
}

/** The attempt number of the new offer, or undefined when the delivery was not free. */
export function offer(db: Database, id: string, holder: Holder, now: number): number | undefined {
	const row = db
		.query<{ attempt: number }, [string, string, string, string, number, string, number]>(
			`UPDATE deliveries SET state = 'offered', attempt = attempt + 1, to_member = ?, agent_id = ?, device_id = ?, instance = ?, deadline = ?,
			 passed_agent = NULL, reason = NULL WHERE envelope_id = ? AND state = 'pending' AND expires_at > ? RETURNING attempt`,
		)
		.get(holder.memberId, holder.agentId, holder.deviceId, holder.instance, now + OFFER_MS, id, now);
	return row?.attempt;
}

/** How many more model runs for this person, caused by this other person, stay within the rates. Their own agents' do not count. */
function room(db: Database, to: string, from: string, now: number): number {
	const total = db
		.query<{ n: number }, [string, number]>("SELECT count(*) AS n FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id WHERE d.to_member = ? AND e.from_member <> d.to_member AND d.run_at > ?")
		.get(to, now - RUNS_TOTAL_WINDOW_MS);
	const sender = db
		.query<{ n: number }, [string, string, number]>("SELECT count(*) AS n FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id WHERE d.to_member = ? AND e.from_member = ? AND d.run_at > ?")
		.get(to, from, now - RUNS_PER_SENDER_WINDOW_MS);
	return Math.min(RUNS_TOTAL - (total?.n ?? 0), RUNS_PER_SENDER - (sender?.n ?? 0));
}

/**
 * Whether this may start a model run now. Between one person's own machines always (D54, D56).
 * Only legacy releases bypass the reply and age limits. No release bypasses the rates.
 */
function mayRun(db: Database, row: DeliveryRow, now: number): boolean {
	if (row.to_member === row.from_member) return true;
	if ((row.mail_to !== null || !row.released) && (row.hops > MAX_HOPS || row.accepted_at <= now - MAX_RUN_AGE_MS)) return false;
	return room(db, row.to_member ?? "", row.from_member, now) > 0;
}

/**
 * Local limits and sealed direct mail retry without a person. Legacy cross-account traffic keeps its original lanes.
 */
export function freeLimited(db: Database, fx: Effects, now: number): void {
	const due = `d.state = 'held' AND d.expires_at > ? AND coalesce(d.deadline, 0) <= ? AND ${RATE_HOLD}`;
	for (const row of rows(db, due, now, now)) {
		if (wakeExpired(row, now)) timeout(db, fx, row);
		else if (mayRun(db, row, now)) back(db, fx, row, now, {});
		else if (row.hops > MAX_HOPS || row.accepted_at <= now - MAX_RUN_AGE_MS) dismiss(db, fx, row, "refused", "limit");
		else db.query("UPDATE deliveries SET deadline = ? WHERE envelope_id = ?").run(now + RATE_RETRY_MS, row.envelope_id);
	}
}

/** The granted row, or undefined when there is nothing to grant: not this offer any more, or over a limit and so held. */
export function take(db: Database, fx: Effects, holder: Conversation, frame: ClientFrameOf<"take">, now: number, row = deliveryById(db, frame.delivery)): DeliveryRow | undefined {
	if (!row || row.state !== "offered" || row.attempt !== frame.attempt || row.agent_id !== holder.agentId || row.instance !== holder.instance) return undefined;
	if (wakeExpired(row, now)) {
		timeout(db, fx, row);
		return undefined;
	}
	if (row.expires_at <= now) return undefined;
	if (!receivesMail(row, holder) || (row.mail_to !== null && !frame.run)) {
		back(db, fx, row, now, { passed: holder.agentId });
		return undefined;
	}
	if (frame.run && !mayRun(db, row, now)) {
		back(db, fx, row, now, { held: "limit" });
		return undefined;
	}
	db.query("UPDATE deliveries SET state = 'granted', deadline = ?, run_at = CASE WHEN ? THEN ? ELSE run_at END WHERE envelope_id = ?").run(row.expires_at + SETTLE_MS, frame.run, now, row.envelope_id);
	fx.landed.add(holder.memberId);
	return { ...row, state: "granted" };
}

/**
 * Grants held and still unoffered mail to the conversation a person is typing in, oldest first, up to `maxBytes`.
 * `projects` are the ids it declares; `ended` says whether another conversation may be passed over.
 */
export function takeHeld(db: Database, fx: Effects, holder: Conversation, projects: ReadonlySet<string>, maxBytes: number, ended: (agentId: string) => boolean, now: number): DeliveryRow[] {
	const limit = Math.min(maxBytes, MAX_HELD_BYTES);
	const granted: DeliveryRow[] = [];
	let bytes = 0;
	// Typing a prompt must not claim a sealed message on behalf of the standalone wake lane.
	const due = `d.state IN ('held','pending') AND d.to_member = ? AND d.expires_at > ? AND (d.to_member = d.from_member OR (? AND NOT ${SEALED}))`;
	for (const row of rows(db, due, holder.memberId, now, Number(holder.legacy))) {
		if (!comesWithPrompt(row, holder, projects, ended)) continue;
		bytes += row.bytes;
		if (bytes > limit || granted.length === MAX_HELD_GRANTS) break;
		db.query(
			`UPDATE deliveries SET state = 'granted', attempt = attempt + 1, agent_id = ?, device_id = ?, instance = ?, was_held = 1, reason = NULL,
			 passed_agent = NULL, deadline = ? WHERE envelope_id = ?`,
		).run(holder.agentId, holder.deviceId, holder.instance, row.expires_at + SETTLE_MS, row.envelope_id);
		granted.push({ ...row, state: "granted", attempt: row.attempt + 1 });
	}
	if (granted.length > 0) fx.landed.add(holder.memberId);
	return granted;
}

/** The newest messages to a person that one of their conversations took or refused, however that ended. */
export function landed(db: Database, memberId: string, now: number): RelayFrameOf<"landed">["items"] {
	const member = memberName(db, memberId);
	return db
		.query<{ delivery: string; from: string; handle: string; accepted_at: number; state: DeliveryState; side_answered: number }, [string, number]>(
			`SELECT d.envelope_id AS delivery, e.from_address AS "from", a.handle, e.accepted_at, d.state, d.side_answered FROM deliveries d
			 JOIN envelopes e ON e.id = d.envelope_id JOIN agents a ON a.id = d.agent_id
			 WHERE d.to_member = ? AND e.accepted_at > ? AND d.state IN ('granted','unsure','recorded','answered','refused','unconfirmed')
			 ORDER BY e.accepted_at DESC, e.rowid DESC LIMIT 20`,
		)
		.all(memberId, now - DAY)
		.map(row => ({
			delivery: row.delivery,
			from: row.from,
			by: `${member}@${row.handle}`,
			sent_ago_s: Math.max(0, Math.floor((now - row.accepted_at) / 1000)),
			outcome: outcomeOf(row.state, row.side_answered === 1),
		}));
}

function outcomeOf(state: DeliveryState, sideAnswered: boolean): Outcome {
	if (state === "refused") return "refused";
	if (state === "answered" || sideAnswered) return "answered";
	return state === "recorded" ? "read" : "unknown";
}

/** What a plugin says happened to a delivery. A stale or foreign acknowledgement changes nothing. */
export function ack(db: Database, fx: Effects, holder: Holder, frame: ClientFrameOf<"ack">, now: number): void {
	const row = deliveryById(db, frame.delivery);
	if (!row || row.attempt !== frame.attempt || row.device_id !== holder.deviceId) return;
	const here = row.agent_id === holder.agentId && row.instance === holder.instance;
	// Another conversation on this machine sees the grant in welcome.open, but cannot see an opening in progress.
	// Only after disconnect (unsure) can the machine's shared journal settle it on the opener's behalf.
	if (row.sealed && row.state === "granted" && !here) return;
	const offeredHere = row.state === "offered" && here;
	const taken = row.state === "granted" || row.state === "unsure";
	switch (frame.state) {
		case "held":
			if (!offeredHere && !taken) return;
			// Once a wake was handed over, losing it is ambiguous. It cannot ride a prompt or spend the same run again.
			if (taken && row.sealed && (frame.reason ?? "waiting") === "waiting") return invalidateMail(db, fx, row, null);
			back(db, fx, row, now, { held: frame.reason ?? "waiting" });
			if (taken) fx.landed.add(holder.memberId);
			return;
		case "side_answered":
			if (!taken) return;
			// Whichever conversation of that machine says so has it now, after a restart included.
			db.query("UPDATE deliveries SET side_answered = 1, state = 'granted', agent_id = ?, instance = ?, deadline = ?, reason = NULL WHERE envelope_id = ?").run(
				holder.agentId,
				holder.instance,
				row.expires_at + SETTLE_MS,
				row.envelope_id,
			);
			fx.landed.add(holder.memberId);
			reached(db, fx, row);
			return;
		case "refused":
			if (!offeredHere && !taken) return;
			// A plugin that repeats a refusal it remembers gives no reason, and this is the only one it remembers. Without
			// any, a person dropped the message.
			end(db, fx, row.envelope_id, "refused", frame.reason ?? "untrusted");
			fx.landed.add(holder.memberId);
			return;
		case "released":
			if (offeredHere) back(db, fx, row, now, { passed: holder.agentId });
			// Between one person's own machines it is decided anew whether it may go in by itself.
			else if (taken) back(db, fx, row, now, row.was_held && row.to_member !== row.from_member ? { held: frame.reason ?? "waiting" } : { passed: holder.agentId });
			return;
		case "queued":
			if (row.state === "unsure" && here) {
				db.query("UPDATE deliveries SET state = 'granted', deadline = ?, reason = NULL WHERE envelope_id = ?").run(row.expires_at + SETTLE_MS, row.envelope_id);
			}
			return;
		case "recorded":
			if (!taken && row.state !== "unconfirmed") return;
			end(db, fx, row.envelope_id, row.side_answered ? "answered" : "recorded", null);
			fx.landed.add(holder.memberId);
			return;
		case "answered":
			if (!taken && row.state !== "unconfirmed" && row.state !== "recorded") return;
			end(db, fx, row.envelope_id, "answered", null);
			fx.landed.add(holder.memberId);
			return;
	}
}

/** The connection that held these is gone: an offer is free again, a grant may or may not have arrived. */
function drop(db: Database, fx: Effects, row: DeliveryRow, now: number): void {
	if (row.state === "offered") back(db, fx, row, now, {});
	else if (row.state === "granted") end(db, fx, row.envelope_id, row.expires_at <= now ? "unconfirmed" : "unsure", null);
}

export function dropAgent(db: Database, fx: Effects, agentId: string, now: number): void {
	for (const row of rows(db, "d.agent_id = ? AND d.state IN ('offered','granted')", agentId)) drop(db, fx, row, now);
}

/** At start no connection exists, whatever the last run believed. */
export function dropAll(db: Database, fx: Effects, now: number): void {
	for (const row of rows(db, "d.state IN ('offered','granted')")) drop(db, fx, row, now);
}

/** The conversation no longer serves some project: what was only offered there goes back. A grant stays. */
export function withdrawOffers(db: Database, fx: Effects, conversation: Conversation, keep: ReadonlySet<string>, now: number): void {
	for (const row of rows(db, "d.agent_id = ? AND d.state = 'offered'", conversation.agentId)) {
		if ((keep.has(row.project_id) || row.want_agent === conversation.agentId) && receivesMail(row, conversation)) continue;
		withdraw(fx, row);
		back(db, fx, row, now, {});
	}
}

/** Withdrawing automatic consent may free an offer, never a sealed grant that might already have arrived. */
export function withdrawConsent(db: Database, fx: Effects, agentId: string, now: number, applies: (row: DeliveryRow) => boolean): void {
	for (const row of rows(db, "d.agent_id = ? AND d.state IN ('offered','granted')", agentId)) {
		if (!applies(row)) continue;
		if (row.state === "offered") {
			withdraw(fx, row);
			back(db, fx, row, now, {});
		} else if (row.sealed) invalidateMail(db, fx, row, null);
	}
}

/** A person lets a waiting message be offered again. False when it does not wait any more. */
export function release(db: Database, id: string, now: number): boolean {
	return (
		db
			.query("UPDATE deliveries SET state = 'pending', reason = NULL, deadline = NULL, held_at = NULL, released = 1 WHERE envelope_id = ? AND state = 'held' AND side_answered = 0 AND expires_at > ?")
			.run(id, now).changes > 0
	);
}

/** A person drops a message nobody has taken: it goes to no one, and its sender is told. */
export function cancel(db: Database, fx: Effects, row: DeliveryRow): void {
	dismiss(db, fx, row, row.side_answered ? "answered" : "refused", null);
}

/** Losing access ends human reads permanently without changing what the sender knows. */
function erasePreviews(db: Database, where: string, ...ids: string[]): void {
	db.query(`UPDATE envelopes SET body = '', sig = '', fingerprint = '' WHERE fingerprint <> '' AND id IN (
		SELECT d.envelope_id FROM deliveries d WHERE d.wake_timeout = 1 AND ${where})`).run(...ids);
}

/** A person left a project: nothing unread for it reaches them. A question for anyone goes to someone else. */
export function refuseMember(db: Database, fx: Effects, memberId: string, projectId: string, now: number): void {
	db.query("DELETE FROM wake_allowances WHERE project_id = ?1 AND (recipient = ?2 OR sender = ?2)").run(projectId, memberId);
	erasePreviews(db, "d.project_id = ?1 AND (d.from_member = ?2 OR d.to_member = ?2)", projectId, memberId);
	// Neither a release nor a later re-grant of access may resurrect a previously sealed send.
	for (const row of rows(db, `${OPEN} AND d.project_id = ? AND (d.from_member = ? OR d.to_member = ?) AND ${SEALED}`, projectId, memberId, memberId)) {
		invalidateMail(db, fx, row, "not_member");
	}
	for (const row of rows(db, "d.to_member = ? AND d.project_id = ? AND d.state IN ('pending','offered','held')", memberId, projectId)) {
		if (row.anyone && row.state === "pending") continue;
		if (row.anyone && row.state === "offered") {
			withdraw(fx, row);
			back(db, fx, row, now, {});
		} else dismiss(db, fx, row, "refused", "not_member");
	}
}

/** A person is out, suspended or removed: nothing unread of theirs, or for them, is delivered. */
export function refusePerson(db: Database, fx: Effects, memberId: string, now: number): void {
	db.query("DELETE FROM wake_allowances WHERE recipient = ?1 OR sender = ?1").run(memberId);
	erasePreviews(db, "(d.from_member = ?1 OR d.to_member = ?1)", memberId);
	for (const row of rows(db, "d.from_member = ? AND d.state IN ('pending','offered','held')", memberId)) dismiss(db, fx, row, "refused", "revoked");
	for (const row of rows(db, "d.to_member = ? AND d.state IN ('pending','offered','held')", memberId)) {
		if (row.anyone && row.state === "offered") {
			withdraw(fx, row);
			back(db, fx, row, now, {});
		} else dismiss(db, fx, row, "refused", "not_member");
	}
}

/** A project is gone: nothing unread for it is delivered, and what was taken is no longer followed. */
export function refuseProject(db: Database, fx: Effects, projectId: string): void {
	db.query("DELETE FROM wake_allowances WHERE project_id = ?").run(projectId);
	erasePreviews(db, "d.project_id = ?", projectId);
	for (const row of rows(db, `${OPEN} AND d.project_id = ?`, projectId)) {
		if (row.sealed) invalidateMail(db, fx, row, "not_member");
		else if (row.state === "granted" || row.state === "unsure") end(db, fx, row.envelope_id, "unconfirmed", null);
		else dismiss(db, fx, row, "refused", "not_member");
	}
}

/**
 * A device was removed. Only unread offers of sealed mail can move to another addressed device.
 * For other traffic what it never settled goes back to its person while there is time. Unless the device `left`
 * of its own accord, everything it took goes back, whatever it claimed about it, because a thief would have said "read".
 */
export function revokeDeliveries(db: Database, fx: Effects, deviceId: string, now: number, left: boolean): void {
	erasePreviews(db, "EXISTS(SELECT 1 FROM envelopes e WHERE e.id = d.envelope_id AND e.from_device = ?)", deviceId);
	if (!left) {
		db.query("UPDATE deliveries SET side_answered = 0 WHERE device_id = ?").run(deviceId);
		for (const row of rows(db, "d.state IN ('pending','offered','held') AND e.from_device = ?", deviceId)) dismiss(db, fx, row, "refused", "revoked");
	}
	// A sealed message cannot outlive its signer, its grant holder or its last addressed device.
	for (const row of rows(db, `${OPEN} AND ${SEALED} AND (e.from_device = ?1 OR (d.device_id = ?1 AND d.state IN ('granted','unsure')) OR (
		EXISTS(SELECT 1 FROM json_each(d.mail_to) WHERE value = ?1) AND NOT EXISTS(
			SELECT 1 FROM json_each(d.mail_to) j JOIN devices v ON v.id = j.value WHERE v.revoked_at IS NULL)))`, deviceId)) {
		invalidateMail(db, fx, row, "revoked");
	}
	const settled = left ? "" : ` OR (d.expires_at > ?2 AND d.state IN ('recorded','answered','refused','unconfirmed') AND NOT ${SEALED})`;
	const params = left ? [deviceId] : [deviceId, now];
	for (const row of rows(db, `d.device_id = ?1 AND (d.state IN ('offered','granted','unsure')${settled})`, ...params)) {
		withdraw(fx, row);
		// Too late to read it anywhere, but whoever sent it should not believe that it was.
		if (row.state !== "offered" && row.expires_at <= now) end(db, fx, row.envelope_id, "unconfirmed", "revoked");
		else back(db, fx, row, now, {});
		if (row.to_member) fx.landed.add(row.to_member);
	}
}

/** The database came from a backup: what was open in it may have been delivered since. */
export function abandonOpen(db: Database, fx: Effects): void {
	db.run("DELETE FROM wake_allowances");
	db.run("UPDATE devices SET inbox_others = 'ask' WHERE inbox_others = 'automatic'");
	for (const row of rows(db, OPEN)) end(db, fx, row.envelope_id, "unconfirmed", "restored");
}

/**
 * A day after sending, the text, its signature and its hash go, whatever became of the message: either of the last two
 * lets a holder of the database confirm a guessed short text. The row stays, so that a repeat is still recognised.
 */
export function eraseText(db: Database, now: number): boolean {
	return db.query("UPDATE envelopes SET body = '', sig = '', fingerprint = '' WHERE expires_at <= ? AND body <> ''").run(now).changes > 0;
}

export function sweep(db: Database, fx: Effects, now: number): void {
	const due = `${OPEN} AND (d.expires_at <= ?1 OR (d.state IN ('offered','granted') AND d.deadline <= ?1)
		OR (d.mail_to IS NOT NULL AND d.state IN ('pending','offered','held') AND d.side_answered = 0 AND d.expires_at <= ?2))`;
	for (const row of rows(db, due, now, now + WAKE_BEFORE_EXPIRY)) {
		if ((row.state === "pending" || row.state === "offered" || row.state === "held") && wakeExpired(row, now)) {
			timeout(db, fx, row);
			continue;
		}
		switch (row.state) {
			case "offered":
				withdraw(fx, row);
				back(db, fx, row, now, { passed: row.agent_id });
				break;
			case "pending":
			case "held":
				end(db, fx, row.envelope_id, "expired", null);
				break;
			case "granted":
				// A grant may still be settled for a while after the message's own time.
				if (row.deadline !== null && row.deadline <= now) end(db, fx, row.envelope_id, "unconfirmed", null);
				break;
			case "unsure":
				end(db, fx, row.envelope_id, "unconfirmed", null);
				break;
		}
	}
	db.query(
		`DELETE FROM envelopes WHERE accepted_at <= ? AND EXISTS(SELECT 1 FROM deliveries d WHERE d.envelope_id = envelopes.id
		 AND d.state IN ('recorded','answered','refused','expired','unconfirmed'))`,
	).run(now - RETENTION_MS);
}
