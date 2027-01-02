import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CLOSE,
	exportKey,
	GRACE_MS,
	HOUR,
	isGithubLogin,
	type Issue,
	type WorkItem,
	type KeyPair,
	MAX_FRAME_BYTES,
	MAX_WAITING_ITEMS,
	MINUTE,
	RELAY_WARMUP_MS,
	type RelayFrame,
	type RelayFrameOf,
	signStatement,
} from "@omp-mesh/protocol";
import type { ServerWebSocket } from "bun";
import { type Change, compare, snapshot } from "./access";
import type { BackupJob, BackupResult } from "./backup-worker";
import { QuietLog } from "./limiter";
import { changedMail, type MailSession, receivesMail, syncMail } from "./mail";
import { ReportThread } from "./report-thread";
import { KEY_FILE, parseRevoked, type Revoked, REVOKED_FILE, revokedText, writeRevoked } from "./store/backup";
import { zoneName } from "./store/days";
import { Meter } from "./store/meter";
import { DB_FILE, type Store } from "./store/db";
import { waitsForGithub } from "./store/identities";
import {
	abandonOpen,
	type Candidate,
	candidates,
	type DeliveryRow,
	deliveryById,
	dropAgent,
	dropAll,
	Effects,
	eraseText,
	mailHeads,
	offer,
	openOffers,
	pruneEnvelopes,
	receiptOf,
	landed,
	refuseMember,
	refusePerson,
	freeLimited,
	revokeDeliveries,
	sweep,
	tickProbe,
	unsettled,
	comesWithPrompt,
	heldMessages,
	returnsHome,
	whyWaits,
} from "./store/deliveries";
import {
	labelOf,
	addedDevices,
	anyMember,
	audit,
	catalogFor,
	deviceById,
	deviceByKey,
	type DeviceRow,
	isOnProject,
	type ListedProject,
	listProjects,
	memberName,
	meshDevices,
	projectByName,
	projectMembers,
	type Removal,
	remotesOf,
	settleVouched,
	splitProjects,
} from "./store/directory";

const PRESENCE_INTERVAL_MS = 1000;
/** A device that comes back from a backup would reuse handles given out after it; skip far past them. */
const RESTORE_HANDLE_SKIP = 10_000;
const ANYONE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Refused sign-ins written to the audit log in an hour. */
const REFUSALS_PER_HOUR = 30;
/** A compiled relay finds the worker among its own files, by the path it was built from. */
const BACKUP_WORKER = Bun.main.startsWith("/$bunfs/") ? "./backup-worker.ts" : new URL("./backup-worker.ts", import.meta.url).href;

export interface SocketData {
	source: string;
	conn?: Conn;
}

/** One socket, from its upgrade until it closes. */
export interface Conn {
	ws: ServerWebSocket<SocketData>;
	source: string;
	stage: "new" | "challenged" | "live";
	/** Once true, nothing it sent or sends is acted on and nothing is sent to it. */
	closed: boolean;
	timer?: Timer;
	clientNonce: string;
	relayNonce: string;
	conversation?: Conversation;
}

/** A conversation that is connected, or within its grace period after losing its connection. */
export interface Conversation {
	agentId: string;
	deviceId: string;
	deviceKey: string;
	memberId: string;
	member: string;
	address: string;
	instance: string;
	declared: string[];
	mail?: MailSession;
	/** Neither this connection nor this device has ever advertised sealed mail. */
	legacy: boolean;
	state: "idle" | "busy";
	branch?: string;
	issue?: Issue;
	/** What it works on, for its own person's conversations only. `since` is a time here. */
	work: (Omit<WorkItem, "since_s"> & { since: number })[];
	/** Since when it has been in this state. */
	stateSince: number;
	typedAt?: number;
	activeAt: number;
	openedAt: number;
	/** Times of the sends in the last minute. */
	sends: number[];
	conn?: Conn;
	lostAt: number;
	/** The catalog payload it was last sent. */
	catalog: string;
	/** The projects its last `welcome` listed. */
	welcomed: string;
	/** What the last `waiting` it was sent said, but for ages; empty before the first. */
	waiting: string;
	/** When a send of it was last logged as over the rate limit. */
	limitLoggedAt: number;
	/** Whether its device counts as the person's own yet; until then nothing of theirs or anyone's reaches it. */
	vouched: boolean;
	/** The projects its last `welcome` listed as joined. */
	joined: string[];
	/** It is held because it read something private, so that nothing of it is counted. */
	private: boolean;
	/** It has been counted as a conversation. */
	counted: boolean;
}

/** Offers a conversation may have unanswered; more wait, so that a backlog cannot overrun its socket. */
export const MAX_OPEN_OFFERS = 32;

interface AgentRow {
	id: string;
	member_id: string;
	retired_at: number | null;
	offline_at: number | null;
	/** For one that is offline: since when its connection is gone. */
	last_seen_at: number;
}

export const issueText = (issue: Issue): string => `${issue.repo}#${issue.number}`;

export class Hub {
	readonly store: Store;
	readonly key: KeyPair;
	readonly log: (line: string) => void;
	readonly githubUrl: string;
	/** For what need not prove who it is, or could repeat itself without end. */
	readonly quiet: QuietLog;
	/** Conversations by agent id. */
	readonly live = new Map<string, Conversation>();
	/** Secondary index: live conversations grouped by member id. */
	readonly liveByMember = new Map<string, Set<Conversation>>();
	/** Times of each member's sends in the last minute, over all their conversations. */
	readonly memberSends = new Map<string, number[]>();
	readonly conns = new Set<Conn>();
	readonly meter: Meter;
	readonly reports: ReportThread;
	/** Lightweight live-update subscribers (for console SSE push). Never carries message text. */
	readonly events = new Set<(topic: string) => void>();
	stopped = false;
	/** Requests turned away since the start because the proxy in front does not say what it must; shown under Health. */
	proxyRefused: { refused: number; at: number; problem: string } | undefined;
	#startedAt = 0;
	#lastRetention = Number.NEGATIVE_INFINITY;
	#projectByName = new Map<string, { id: string; remotes: string[] }>();
	#projectNameById = new Map<string, string>();
	#database: string;
	#revokedPath: string;
	#revoked = new Set<string>();
	/** What was taken from people; see {@link Revoked}. */
	#people: Revoked["people"] = {};
	#invitations = new Set<string>();
	#unlinked = new Set<string>();
	#passkeys = new Set<string>();
	/** Highest mail directory revision given out, kept beside the database across restores. */
	#mailRevision?: number;
	#refusals = { since: Number.NEGATIVE_INFINITY, n: 0 };
	/** Projects whose list is to be sent again: to everybody, or only to the people whose own work changed. */
	#dirty = new Map<string, "all" | Set<string>>();
	#presenceSent = new Map<string, number>();
	/** Text was erased that the write-ahead log still holds. */
	#erased = false;
	#checkpointed = Number.NEGATIVE_INFINITY;
	#relayUpdate: string | undefined;

	constructor(dir: string, store: Store, key: KeyPair, log: (line: string) => void, githubUrl: string) {
		this.githubUrl = githubUrl;
		this.store = store;
		this.key = key;
		this.log = log;
		this.quiet = new QuietLog(log);
		this.#revokedPath = join(dir, REVOKED_FILE);
		this.#database = join(dir, DB_FILE);
		this.meter = new Meter(store);
		this.reports = new ReportThread(this.#database);
	}

	/**
	 * Brings the database in line with a relay that has no connections yet. `timeZone` is taken when none was chosen
	 * before, else this machine's own.
	 */
	start(timeZone?: string): void {
		const db = this.store.db;
		this.#chooseZone(timeZone);
		if (existsSync(this.#revokedPath)) {
			const revoked = parseRevoked(readFileSync(this.#revokedPath, "utf8"), this.#revokedPath);
			this.#revoked = new Set(revoked.keys);
			this.#people = revoked.people;
			this.#invitations = new Set(revoked.invitations);
			this.#unlinked = new Set(revoked.unlinked);
			this.#passkeys = new Set(revoked.passkeys);
			this.#mailRevision = revoked.mailRevision;
		}
		const restored = db.query<{ restored: number }, []>("SELECT restored FROM meta").get()?.restored === 1;
		if (restored) {
			this.commit((fx, now) => {
				abandonOpen(db, fx);
				db.query("UPDATE meta SET epoch = ?, restored = 0").run(crypto.randomUUID());
				// Reissue catalogs and advance even unchanged mail directories. Several revisions can share
				// one millisecond, and the clock may have gone back since the last publication.
				const revision = Math.max(now, (this.#mailRevision ?? 0) + 1);
				db.query("UPDATE members SET catalog_hash = NULL, mail_revision = max(mail_revision + 1, ?)").run(revision);
				db.run(`UPDATE devices SET next_handle = next_handle + ${RESTORE_HANDLE_SKIP}`);
				db.run("UPDATE enroll_codes SET expires_at = 0");
				db.run("DELETE FROM sessions");
				db.run("DELETE FROM owner_links");
				db.run("DELETE FROM passkey_codes");
				db.query("UPDATE service_keys SET revoked_at = ? WHERE revoked_at IS NULL").run(now);
				this.#takeAgain(now);
				for (const [id, { erased }] of Object.entries(this.#people)) if (erased !== undefined) this.meter.fold([id], erased);
			});
			this.log("serving a restored backup: new epoch, open messages are unconfirmed, unused codes, sessions and service keys are void");
		}
		for (const key of this.#revoked) {
			const device = deviceByKey(db, key);
			// The file names every key that was removed, so what it leaves out was meant to stay.
			if (device && device.revoked_at === null) this.revoke(device.id, "revoked.json", "removed", true);
		}
		this.#startedAt = this.store.now();
		this.commit((fx, now) => {
			dropAll(db, fx, now);
			// Their connections are on the way back.
			db.query("UPDATE agents SET online = 0, offline_at = ?, last_seen_at = ? WHERE online = 1").run(now + RELAY_WARMUP_MS, now);
		});
	}

	addLive(conversation: Conversation): void {
		const previous = this.live.get(conversation.agentId);
		if (previous) {
			const prevSet = this.liveByMember.get(previous.memberId);
			prevSet?.delete(previous);
			if (prevSet?.size === 0) this.liveByMember.delete(previous.memberId);
		}
		this.live.set(conversation.agentId, conversation);
		let set = this.liveByMember.get(conversation.memberId);
		if (!set) this.liveByMember.set(conversation.memberId, (set = new Set()));
		set.add(conversation);
	}

	removeLive(agentId: string): void {
		const conversation = this.live.get(agentId);
		if (!conversation) return;
		this.live.delete(agentId);
		const set = this.liveByMember.get(conversation.memberId);
		set?.delete(conversation);
		if (set?.size === 0) this.liveByMember.delete(conversation.memberId);
	}

	emitEvent(topic: string): void {
		for (const fn of this.events) fn(topic);
	}

	invalidateProjects(): void {
		this.#projectByName.clear();
		this.#projectNameById.clear();
	}

	projectInfo(name: string): { id: string; remotes: string[] } | undefined {
		const cached = this.#projectByName.get(name);
		if (cached !== undefined) return cached;
		const project = projectByName(this.store.db, name);
		if (!project) return undefined;
		const info = { id: project.id, remotes: remotesOf(this.store.db, project.id) };
		this.#projectByName.set(name, info);
		this.#projectNameById.set(project.id, name);
		return info;
	}

	projectNameOf(id: string): string {
		const cached = this.#projectNameById.get(id);
		if (cached !== undefined) return cached;
		const row = this.store.db.query<{ name: string }, [string]>("SELECT name FROM projects WHERE id = ?").get(id);
		if (!row) return "";
		this.#projectNameById.set(id, row.name);
		return row.name;
	}

	recordMailRevision(revision: number): void {
		if (revision > (this.#mailRevision ?? 0)) this.#writeTaken(revision);
	}

	isRevokedKey(key: string): boolean {
		return this.#revoked.has(key);
	}

	/** Days are named in one zone, chosen once, so that a day's numbers never move. */
	#chooseZone(wanted: string | undefined): void {
		const name = wanted === undefined ? undefined : zoneName(wanted);
		if (wanted !== undefined && name === undefined) throw new Error(`${wanted} is not a time zone; name one such as Europe/Berlin`);
		const chosen = this.store.db.query<{ time_zone: string | null }, []>("SELECT time_zone FROM settings").get()?.time_zone;
		if (chosen == null) {
			this.store.db.query("UPDATE settings SET time_zone = ?").run(name ?? zoneName(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "UTC");
			this.meter.configure();
		} else if (name !== undefined && name !== chosen) {
			this.log(`the time zone stays ${chosen}, chosen before; change it with \`api settings.update\``);
		}
	}

	/**
	 * Changes the relay's settings. With only groups recorded from now on, what was recorded per person goes into the
	 * sums, and every connection hears how numbers are kept.
	 */
	changeSettings(change: () => void): void {
		this.meter.flush();
		const before = this.meter.mode;
		this.store.tx(() => {
			change();
			const mode = this.store.db.query<{ metrics: string }, []>("SELECT metrics FROM settings").get()?.metrics;
			if (mode === "groups" && before === "people") this.meter.foldEveryone();
		});
		this.meter.configure();
		if (this.meter.mode === before) return;
		for (const conversation of this.live.values()) {
			if (conversation.conn && conversation.vouched) this.send(conversation.conn, this.welcomeFrame(conversation));
		}
	}

	/** Takes a person's numbers out, and notes it beside the database so that restoring an older copy cannot undo it. */
	eraseNumbers(memberId: string, record: () => void): void {
		this.meter.flush();
		const member = anyMember(this.store.db, memberId);
		if (!member) return;
		this.#people[memberId] = { ...this.#people[memberId], role: member.role, suspended: member.suspended_at !== null, removed: member.removed_at !== null, erased: this.meter.day() };
		this.#writeTaken();
		this.store.tx(() => {
			this.meter.fold([memberId]);
			record();
		});
	}

	/** Writes a backup of the database, the relay's key and what was taken away into `file`, beside the relay. */
	backup(file: string): Promise<void> {
		const job: BackupJob = { database: this.#database, file, files: { [KEY_FILE]: exportKey(this.key), [REVOKED_FILE]: revokedText(this.#taken()) } };
		const worker = new Worker(BACKUP_WORKER);
		const done = Promise.withResolvers<void>();
		worker.onmessage = (event: MessageEvent<BackupResult>) => {
			const result = event.data;
			if (result.ok) done.resolve();
			else done.reject(Object.assign(new Error(result.message), { code: result.code }));
		};
		worker.onerror = event => done.reject(new Error(event.message));
		worker.postMessage(job);
		return done.promise.finally(() => worker.terminate());
	}

	/** A restored database is older than what `revoked.json` remembers having taken from people: take it again. */
	#takeAgain(now: number): void {
		const db = this.store.db;
		for (const [id, mark] of Object.entries(this.#people)) {
			db.query(
				`UPDATE members SET role = CASE WHEN ?1 = 'member' THEN 'member' WHEN ?1 = 'admin' AND role = 'owner' THEN 'admin' ELSE role END,
				 suspended_at = CASE WHEN ?2 THEN coalesce(suspended_at, ?4) ELSE suspended_at END,
				 removed_at = CASE WHEN ?3 THEN coalesce(removed_at, ?4) ELSE removed_at END WHERE id = ?5`,
			).run(mark.role, mark.suspended, mark.removed, now, id);
			// An invitation ends no later than it was last set to.
			if (mark.ends !== undefined) db.query("UPDATE identities SET ends_day = min(coalesce(ends_day, ?1), ?1) WHERE member_id = ?2 AND invited_at IS NOT NULL").run(mark.ends, id);
		}
		for (const id of this.#invitations) db.query("DELETE FROM invitations WHERE id = ?").run(id);
		for (const unlinked of this.#unlinked) db.query("DELETE FROM identities WHERE server || ' ' || subject || ' ' || member_id = ?").run(unlinked);
		for (const passkey of this.#passkeys) db.query("DELETE FROM passkeys WHERE credential_id = ?").run(passkey);
		// Nobody comes in through GitHub before it has been asked about them again.
		db.run("UPDATE github_check SET restored = 1");
	}

	#taken(mailRevision = this.#mailRevision): Revoked {
		return { keys: [...this.#revoked], people: this.#people, invitations: [...this.#invitations], unlinked: [...this.#unlinked], passkeys: [...this.#passkeys], mailRevision };
	}

	/** Beside the database, so that restoring an older copy of it cannot undo what was taken or published. */
	#writeTaken(mailRevision = this.#mailRevision): void {
		writeRevoked(this.#revokedPath, this.#taken(mailRevision));
		this.#mailRevision = mailRevision;
	}

	/** An invitation was used or withdrawn. */
	forgetInvitation(id: string): void {
		this.#invitations.add(id);
		this.#writeTaken();
	}

	/** A passkey was removed. */
	forgetPasskey(credentialId: string): void {
		this.#passkeys.add(credentialId);
		this.#writeTaken();
	}

	forgetIdentity(server: string, subject: number, memberId: string): void {
		this.#unlinked.add(`${server} ${subject} ${memberId}`);
		this.#writeTaken();
	}

	/** The account was linked again, which undoes an earlier unlinking. */
	linked(server: string, subject: number, memberId: string): void {
		if (this.#unlinked.delete(`${server} ${subject} ${memberId}`)) this.#writeTaken();
	}

	/** The day a person's invitation now ends, or that it does not. */
	markEnds(memberId: string, day: number | null): void {
		const member = anyMember(this.store.db, memberId);
		if (!member) return;
		const mark = this.#people[memberId] ?? { role: member.role, suspended: member.suspended_at !== null, removed: member.removed_at !== null };
		this.#people[memberId] = { ...mark, ends: day ?? undefined };
		this.#writeTaken();
	}

	/** A request the proxy did not pass on as it must. Anyone can cause these, so they are counted in the log. */
	refusedProxy(problem: string): void {
		const now = this.store.now();
		this.proxyRefused = { refused: (this.proxyRefused?.refused ?? 0) + 1, at: now, problem };
		this.quiet.say("proxy", `refused a request: ${problem}`, now);
	}

	/**
	 * Notes a refused sign-in, which anybody can cause: an hour records its share and counts the rest, so that a flood
	 * neither fills the disk nor buries what else happened.
	 */
	refusedSignIn(actor: string, action: "session.open" | "session.github" | "session.passkey" | "me.registerPasskey", subject: string, about: { person?: string; address?: string }): void {
		const db = this.store.db;
		this.store.tx(now => {
			if (now - this.#refusals.since >= HOUR) {
				const dropped = this.#refusals.n - REFUSALS_PER_HOUR;
				if (dropped > 0) audit(db, now, "relay", action, `${dropped} more refused sign-ins and passkeys were not recorded`, { refused: true });
				this.#refusals = { since: now, n: 0 };
			}
			if (++this.#refusals.n <= REFUSALS_PER_HOUR) audit(db, now, actor, action, subject, { ...about, refused: true });
		});
	}

	/** Linked people's new connections wait while GitHub has not answered for too long. */
	waits(memberId: string): boolean {
		return waitsForGithub(this.store.db, memberId, this.store.now(), this.meter.day());
	}

	/**
	 * Every change of the directory goes through here, whoever makes it: people, roles, teams, projects and
	 * repositories. Who had access before and after is compared in the same transaction, only what was really lost
	 * ends, and whoever is connected hears of it once, after the commit.
	 */
	change<T>(work: (now: number) => T): T {
		const db = this.store.db;
		const fx = new Effects();
		const { result, change } = this.store.tx(now => {
			const before = snapshot(db);
			const result = work(now);
			const change = compare(before, snapshot(db));
			this.#apply(change, fx, now);
			return { result, change };
		});
		this.invalidateProjects();
		fx.waiting = true;
		for (const member of change.out) this.#turnOut(member);
		this.flush(fx);
		this.refresh(change.members, change.projects, change.everybody);
		this.emitEvent("directory");
		return result;
	}

	/** What ends with what was lost, inside the transaction that lost it. */
	#apply(change: Change, fx: Effects, now: number): void {
		const db = this.store.db;
		for (const member of change.out) {
			refusePerson(db, fx, member, now);
			db.query("DELETE FROM sessions WHERE member_id = ?").run(member);
			db.query("DELETE FROM owner_links WHERE member_id = ?").run(member);
			db.query("DELETE FROM passkey_codes WHERE member_id = ?").run(member);
			db.query("UPDATE enroll_codes SET expires_at = ? WHERE member_id = ? AND device_id IS NULL").run(now, member);
		}
		for (const [project, member] of change.lost) refuseMember(db, fx, member, project, now);
		for (const member of change.demoted) {
			db.query("DELETE FROM passkey_codes WHERE member_id = ?").run(member);
			const ended = db.query<{ name: string }, [number, string]>("UPDATE service_keys SET revoked_at = ? WHERE maker = ? AND revoked_at IS NULL RETURNING name").all(now, member);
			for (const key of ended) audit(db, now, "relay", "keys.revoke", `key ${key.name} of ${memberName(db, member)}`, { person: member });
		}
		let marked = false;
		for (const [member, { mark, less }] of change.changed) {
			if (!less && !Object.hasOwn(this.#people, member)) continue;
			this.#people[member] = { ...mark, erased: this.#people[member]?.erased, ends: this.#people[member]?.ends };
			marked = true;
		}
		// Before the commit, so that the database never holds less than the file says it should.
		if (marked) this.#writeTaken();
	}

	/** A person who is out is out at once; their machines retry and are let back in when the reason goes. */
	#turnOut(memberId: string): void {
		const mine = this.liveByMember.get(memberId);
		if (!mine) return;
		for (const conversation of [...mine]) {
			const conn = conversation.conn;
			if (conn) {
				// Its closing must not count as a connection lost, which would keep its place.
				conn.conversation = undefined;
				this.send(conn, { t: "error", code: "suspended" });
				this.close(conn, CLOSE.suspended);
			}
			this.leave(conversation, "bye", true);
		}
	}

	/** Runs a state change and sends what it caused, after the commit. */
	commit<T>(work: (fx: Effects, now: number) => T): T {
		const fx = new Effects();
		const result = this.store.tx(now => work(fx, now));
		this.flush(fx);
		return result;
	}

	flush(fx: Effects): void {
		for (const event of fx.counted) {
			if (event.what === "delivered") this.meter.delivered(event.sender, event.recipient, event.project);
			else this.meter.count(event.member, [event.project], { [event.what]: 1 });
		}
		for (const { agentId, delivery } of fx.gone) this.sendTo(agentId, { t: "gone", delivery });
		for (const id of fx.receipts) {
			const row = deliveryById(this.store.db, id);
			if (row) this.sendTo(row.from_agent, receiptOf(row));
		}
		for (const memberId of fx.landed) {
			const mine = this.liveByMember.get(memberId);
			if (!mine || mine.size === 0) continue;
			const raw = JSON.stringify({ t: "landed", items: landed(this.store.db, memberId, this.store.now()) } satisfies RelayFrame);
			for (const conversation of mine) if (conversation.conn && conversation.vouched) this.sendRaw(conversation.conn, raw);
		}
		for (const id of fx.waits) {
			const row = deliveryById(this.store.db, id);
			if (row) this.log(`a message from ${row.from_address} to ${row.to_text} waits (${whyWaits(row)}): ${id}`);
		}
		if (fx.waiting) this.syncWaiting();
		if (fx.receipts.size > 0 || fx.landed.size > 0 || fx.waits.length > 0 || fx.waiting) this.emitEvent("deliveries");
	}

	/** The ids of the projects a conversation declares, as far as they exist. */
	declaredIds(conversation: Conversation): Set<string> {
		const ids = new Set<string>();
		for (const name of conversation.declared) {
			const info = this.projectInfo(name);
			if (info) ids.add(info.id);
		}
		return ids;
	}

	/** Tells every conversation in which a prompt would bring in other held messages than it was last told. */
	syncWaiting(): void {
		const listening = [...this.live.values()].filter(c => c.conn && c.vouched);
		if (listening.length === 0) return;
		const now = this.store.now();
		const held = Map.groupBy(heldMessages(this.store.db, [...new Set(listening.map(c => c.memberId))], now), row => row.to_member);
		// Many messages wait for few conversations: each is looked up once.
		const asked = new Map<string, boolean>();
		const ended = (agentId: string): boolean => {
			let known = asked.get(agentId);
			if (known === undefined) asked.set(agentId, (known = this.ended(agentId, now)));
			return known;
		};
		for (const conversation of listening) {
			if (!conversation.conn) continue;
			const mine = held.get(conversation.memberId) ?? [];
			const projects = mine.length > 0 ? this.declaredIds(conversation) : new Set<string>();
			const here = mine.filter(row => (conversation.legacy || row.from_member === conversation.memberId) && comesWithPrompt(row, conversation, projects, ended));
			const oldest = here.slice(0, MAX_WAITING_ITEMS).map(row => ({ row, why: whyWaits(row) }));
			const told = `${here.length} ${oldest.map(({ row, why }) => `${row.envelope_id} ${why}`).join()}`;
			if (told === conversation.waiting) continue;
			conversation.waiting = told;
			const items = oldest.map(({ row, why }) => ({ delivery: row.envelope_id, from: row.from_address, age_s: Math.floor((now - row.accepted_at) / 1000), why }));
			this.send(conversation.conn, { t: "waiting", count: here.length, items });
		}
	}

	sendRaw(conn: Conn, raw: string): void {
		if (conn.closed) return;
		// Zero means Bun dropped it: the reader is too slow to keep.
		if (conn.ws.send(raw) === 0) this.close(conn, CLOSE.slow);
	}

	send(conn: Conn, frame: RelayFrame): void {
		if (conn.closed) return;
		// Record a new high before any reader can remember it, not once per recipient or project.
		if (frame.t === "mail_directory") this.recordMailRevision(frame.revision);
		this.sendRaw(conn, JSON.stringify(frame));
	}

	sendTo(agentId: string, frame: RelayFrame): void {
		const conn = this.live.get(agentId)?.conn;
		if (conn) this.send(conn, frame);
	}

	close(conn: Conn, code: number): void {
		if (conn.closed) return;
		conn.closed = true;
		clearTimeout(conn.timer);
		conn.ws.close(code);
	}

	socketClosed(conn: Conn): void {
		conn.closed = true;
		clearTimeout(conn.timer);
		this.conns.delete(conn);
		const conversation = conn.conversation;
		if (!this.stopped && conversation && conversation.conn === conn) this.leave(conversation, "lost");
	}

	/** A connection ends: `lost` keeps its place for the grace period, `bye` and `retire` do not. */
	leave(conversation: Conversation, how: "lost" | "bye" | "retire", refreshing = false): void {
		const db = this.store.db;
		const joined = this.joined(conversation);
		this.commit((fx, now) => {
			dropAgent(db, fx, conversation.agentId, now);
			if (how !== "lost") fx.waiting = true;
			db.query("UPDATE agents SET online = 0, offline_at = ?, retired_at = ?, last_seen_at = ? WHERE id = ?").run(
				how === "lost" ? now + GRACE_MS : now,
				how === "retire" ? now : null,
				now,
				conversation.agentId,
			);
			conversation.lostAt = now;
		});
		conversation.conn = undefined;
		if (how !== "lost") this.removeLive(conversation.agentId);
		this.log(`${conversation.address} ${how === "lost" ? "lost its connection" : how === "bye" ? "disconnected" : "ended its conversation"}`);
		this.emitEvent("presence");
		// During access changes, refresh directories before sending any new presence or offers.
		if (refreshing) return;
		// A lost connection is shown as `away` until its grace period is over.
		this.markPresence(joined);
		this.route();
	}

	joined(conversation: Conversation): string[] {
		return splitProjects(this.store.db, conversation.memberId, conversation.declared).joined;
	}

	setRelayUpdate(version: string | undefined): void {
		if (this.#relayUpdate === version) return;
		this.#relayUpdate = version;
		for (const conversation of this.live.values()) {
			if (!conversation.conn || !conversation.vouched) continue;
			if (anyMember(this.store.db, conversation.memberId)?.role === "owner") this.send(conversation.conn, this.welcomeFrame(conversation));
		}
	}

	welcomeFrame(conversation: Conversation): RelayFrameOf<"welcome"> {
		const { joined, visiting } = splitProjects(this.store.db, conversation.memberId, conversation.declared);
		conversation.welcomed = JSON.stringify([joined, visiting]);
		conversation.joined = joined;
		const { address, member, vouched } = conversation;
		const usage = vouched ? this.meter.mode : undefined;
		const relayUpdate = vouched && this.#relayUpdate && anyMember(this.store.db, conversation.memberId)?.role === "owner" ? this.#relayUpdate : undefined;
		return {
			t: "welcome",
			address,
			member,
			joined,
			visiting,
			open: unsettled(this.store.db, conversation.deviceId),
			epoch: this.store.epoch(),
			vouched,
			usage,
			...(relayUpdate ? { relay_update: relayUpdate } : {}),
		};
	}

	catalogPayload(memberId: string, projects?: readonly ListedProject[]): string {
		return JSON.stringify(catalogFor(this.store.db, memberId, this.store.now(), projects));
	}

	catalogFrame(payload: string): RelayFrameOf<"catalog"> {
		return { t: "catalog", payload, sig: signStatement(this.key, ["catalog", this.key.publicKey, payload]) };
	}

	devicesFrame(memberId: string): RelayFrameOf<"devices"> {
		return { t: "devices", devices: meshDevices(this.store.db, memberId) };
	}

	pushDevices(memberId: string, except?: Conn): void {
		const mine = this.liveByMember.get(memberId);
		if (!mine) return;
		let raw: string | undefined;
		for (const conversation of mine) {
			if (!conversation.conn || conversation.conn === except) continue;
			raw ??= JSON.stringify(this.devicesFrame(memberId));
			this.sendRaw(conversation.conn, raw);
		}
	}

	/**
	 * Lets in the live conversations of devices that have just come to count as the person's own, without their having
	 * to reconnect.
	 */
	admit(memberId: string): void {
		const db = this.store.db;
		const mine = this.liveByMember.get(memberId);
		const admitted: Conversation[] = [];
		if (mine) {
			for (const conversation of mine) {
				if (conversation.vouched || deviceById(db, conversation.deviceId)?.vouched !== 1) continue;
				conversation.vouched = true;
				admitted.push(conversation);
			}
		}
		for (const conversation of admitted) if (conversation.conn) this.send(conversation.conn, this.welcomeFrame(conversation));
		syncMail(this);
		if (admitted.length === 0) return;
		const landedRaw = JSON.stringify({ t: "landed", items: landed(db, memberId, this.store.now()) } satisfies RelayFrame);
		for (const conversation of admitted) {
			if (!conversation.conn) continue;
			this.sendPresenceTo(conversation);
			this.sendRaw(conversation.conn, landedRaw);
		}
		this.syncWaiting();
		this.markPresence(admitted.flatMap(conversation => this.joined(conversation)));
		this.route();
	}

	/**
	 * After the directory changed: whoever is affected, or now sees another catalog, gets welcome, catalog and presence.
	 * `projects` are those whose people or repositories changed; only they are told who is there again, so that a change
	 * to a hidden project is not noticed outside it.
	 */
	refresh(affected: ReadonlySet<string>, projects: readonly string[], everybody: boolean): void {
		const listed = listProjects(this.store.db);
		const payloads = new Map<string, string>();
		// One transaction for every catalog version, which would otherwise each be written to disk by itself.
		this.store.tx(() => {
			for (const { conn, memberId } of this.live.values()) {
				if (conn && (everybody || affected.has(memberId)) && !payloads.has(memberId)) payloads.set(memberId, this.catalogPayload(memberId, listed));
			}
		});
		// A change everyone sees reaches every conversation: what they have in common is made once.
		const catalogs = new Map<string, string>();
		const updated: Conversation[] = [];
		for (const conversation of this.live.values()) {
			const { conn, memberId } = conversation;
			const payload = payloads.get(memberId);
			if (!conn || payload === undefined) continue;
			const theirs = affected.has(memberId);
			if (!theirs && payload === conversation.catalog) continue;
			conversation.catalog = payload;
			const { joined, visiting } = splitProjects(this.store.db, memberId, conversation.declared);
			if (JSON.stringify([joined, visiting]) !== conversation.welcomed) this.send(conn, this.welcomeFrame(conversation));
			let catalogRaw = catalogs.get(payload);
			if (!catalogRaw) catalogs.set(payload, (catalogRaw = JSON.stringify(this.catalogFrame(payload))));
			this.sendRaw(conn, catalogRaw);
			// Who is there changes only with somebody's access; what else changed of a project is marked below.
			if (theirs && conversation.vouched) updated.push(conversation);
		}
		if (projects.length) syncMail(this);
		const presence = this.#presenceFrames();
		for (const conversation of updated) {
			for (const project of conversation.joined) {
				const raw = presence(project, conversation.memberId)?.raw;
				if (raw && conversation.conn) this.sendRaw(conversation.conn, raw);
			}
		}
		this.markPresence(projects);
		this.route();
	}

	/** Each list is made once, for everybody. Only a person whose conversations are at work gets one of their own, with that. */
	#presenceFrames(): (project: string, memberId: string) => { raw: string; members: readonly string[] } | undefined {
		const lists = new Map<string, { frame: RelayFrameOf<"presence">; raw: string; bytes: number; members: string[] } | undefined>();
		const own = new Map<string, string>();
		const working = new Map<string, Conversation[]>();
		for (const c of this.live.values()) {
			if (c.work.length === 0) continue;
			let list = working.get(c.memberId);
			if (!list) working.set(c.memberId, (list = []));
			list.push(c);
		}
		return (project, memberId) => {
			if (!lists.has(project)) lists.set(project, this.#presenceFrame(project));
			const list = lists.get(project);
			if (!list) return undefined;
			const at = working.get(memberId);
			if (!at) return { raw: list.raw, members: list.members };
			const key = `${memberId} ${project}`;
			let raw = own.get(key);
			if (!raw) own.set(key, (raw = JSON.stringify(this.#withWork(list.frame, list.bytes, at))));
			return { raw, members: list.members };
		};
	}

	/** The list as this person's own conversations get it: with what each of them works on, as far as a frame holds it. */
	#withWork(list: RelayFrameOf<"presence">, bytes: number, working: readonly Conversation[]): RelayFrameOf<"presence"> {
		const remotes = this.projectInfo(list.project)?.remotes ?? [];
		const now = this.store.now();
		const ago = (time: number) => Math.max(0, Math.floor((now - time) / 1000));
		let left = MAX_FRAME_BYTES - bytes;
		const work = new Map<string, Pick<RelayFrameOf<"presence">["peers"][number]["conversations"][number], "work" | "idle_s">>();
		for (const c of working) {
			const items = c.work.filter(({ repo }) => remotes.includes(repo)).map(({ since, ...item }) => ({ ...item, since_s: ago(since) }));
			if (items.length === 0) continue;
			const shown = { work: items, ...(c.state === "idle" ? { idle_s: ago(c.stateSince) } : {}) };
			left -= Buffer.byteLength(JSON.stringify(shown));
			if (left < 0) break;
			work.set(c.address, shown);
		}
		const member = working[0].member;
		const peers = list.peers.map(peer => (peer.member === member ? { ...peer, conversations: peer.conversations.map(c => ({ ...c, ...work.get(c.address) })) } : peer));
		return { ...list, peers };
	}

	#presenceFrame(name: string): { frame: RelayFrameOf<"presence">; raw: string; bytes: number; members: string[] } | undefined {
		const info = this.projectInfo(name);
		if (!info) return undefined;
		const remotes = info.remotes;
		const now = this.store.now();
		const rows = this.store.db
			.query<{ id: string; name: string; login: string | null; display_name: string | null }, [string, string]>(
				`SELECT m.id, m.name, i.login, i.display_name FROM access a JOIN members m ON m.id = a.member_id
				 LEFT JOIN identities i ON i.member_id = m.id AND i.server = ?
				 WHERE a.project_id = ? ORDER BY m.name LIMIT 256`,
			)
			.all(this.githubUrl, info.id);
		const members = rows.map(r => r.id);
		const peers: RelayFrameOf<"presence">["peers"] = rows.map(member => {
			const conversations: RelayFrameOf<"presence">["peers"][number]["conversations"] = [];
			const mine = this.liveByMember.get(member.id);
			if (mine) {
				for (const c of mine) {
					if (!c.vouched || !c.declared.includes(name) || conversations.length === 64) continue;
					conversations.push({
						address: c.address,
						state: c.conn ? c.state : "away",
						mail: (c.conn && !c.private && c.mail?.projects.includes(name)) || undefined,
						branch: c.branch,
						issue: c.issue && remotes.includes(c.issue.repo) ? c.issue : undefined,
						typed_ago_s: c.typedAt === undefined ? undefined : Math.max(0, Math.floor((now - c.typedAt) / 1000)),
					});
				}
			}
			const github = member.login && isGithubLogin(member.login) ? { login: member.login, name: member.display_name ?? undefined } : undefined;
			return { member: member.name, github, conversations };
		});
		const frame: RelayFrameOf<"presence"> = { t: "presence", project: name, peers };
		let raw = JSON.stringify(frame);
		let bytes = Buffer.byteLength(raw);
		if (bytes <= MAX_FRAME_BYTES) return { frame, raw, bytes, members };
		// A display hint must never displace a route or a conversation.
		for (const peer of peers) peer.github = undefined;
		raw = JSON.stringify(frame);
		bytes = Buffer.byteLength(raw);
		if (bytes > MAX_FRAME_BYTES) {
			for (const peer of peers) for (const c of peer.conversations) c.branch = c.issue = undefined;
			raw = JSON.stringify(frame);
			bytes = Buffer.byteLength(raw);
			while (bytes > MAX_FRAME_BYTES) {
				peers.pop();
				raw = JSON.stringify(frame);
				bytes = Buffer.byteLength(raw);
			}
		}
		return { frame, raw, bytes, members };
	}

	sendPresenceTo(conversation: Conversation): void {
		if (!conversation.conn || !conversation.vouched) return;
		const presence = this.#presenceFrames();
		for (const project of this.joined(conversation)) {
			const raw = presence(project, conversation.memberId)?.raw;
			if (raw) this.sendRaw(conversation.conn, raw);
		}
	}

	/** `memberId`: only what this person's conversations work on changed, which nobody else is shown. */
	markPresence(projects: readonly string[], memberId?: string): void {
		for (const project of projects) {
			const to = this.#dirty.get(project);
			if (memberId === undefined) this.#dirty.set(project, "all");
			else if (to === undefined) this.#dirty.set(project, new Set([memberId]));
			else if (to !== "all") to.add(memberId);
		}
		this.flushPresence();
	}

	/** At most one update a second for each project. */
	flushPresence(): void {
		if (this.#dirty.size === 0) return;
		const now = this.store.now();
		const presence = this.#presenceFrames();
		let pushed = false;
		for (const [project, to] of this.#dirty) {
			if (now - (this.#presenceSent.get(project) ?? -PRESENCE_INTERVAL_MS) < PRESENCE_INTERVAL_MS) continue;
			this.#dirty.delete(project);
			this.#presenceSent.set(project, now);
			const info = this.projectInfo(project);
			if (!info) continue;
			// When sending to everyone, iterate members already authorized by `access` (no N+1 isOnProject queries).
			if (to === "all") {
				const base = this.#presenceFrame(project);
				if (!base) continue;
				const byMember = new Map<string, string>();
				for (const memberId of base.members) {
					const mine = this.liveByMember.get(memberId);
					if (!mine) continue;
					for (const listener of mine) {
						if (!listener.conn || !listener.vouched || !listener.declared.includes(project)) continue;
						let raw = byMember.get(memberId);
						if (!raw) {
							raw = presence(project, memberId)?.raw ?? base.raw;
							byMember.set(memberId, raw);
						}
						this.sendRaw(listener.conn, raw);
					}
				}
				pushed = true;
			} else {
				for (const memberId of to) {
					const mine = this.liveByMember.get(memberId);
					if (!mine || !isOnProject(this.store.db, memberId, info.id)) continue;
					const raw = presence(project, memberId)?.raw;
					if (!raw) continue;
					for (const listener of mine) {
						if (listener.conn && listener.vouched && listener.declared.includes(project)) this.sendRaw(listener.conn, raw);
					}
				}
			}
		}
		if (pushed) this.emitEvent("presence");
	}

	#agent(id: string): AgentRow | undefined {
		return this.store.db.query<AgentRow, [string]>("SELECT id, member_id, retired_at, offline_at, last_seen_at FROM agents WHERE id = ?").get(id) ?? undefined;
	}

	/** Whether mail for exactly this conversation may go to another one of the same person. */
	ended(agentId: string, now: number): boolean {
		const agent = this.#agent(agentId);
		if (!agent) return false;
		if (agent.retired_at !== null) return true;
		return agent.offline_at !== null && now >= agent.offline_at && now >= this.#startedAt + RELAY_WARMUP_MS;
	}

	/** Same issue as the sender's, then whoever typed last, then the most recently active. */
	#order(issue: string | null): (a: Conversation, b: Conversation) => number {
		const same = (c: Conversation) => (issue !== null && c.issue && issueText(c.issue) === issue ? 1 : 0);
		return (a, b) => same(b) - same(a) || (b.typedAt ?? -1) - (a.typedAt ?? -1) || b.activeAt - a.activeAt;
	}

	/**
	 * The connected conversations of whom a delivery's destination means: the same for every message with that
	 * destination, so it is asked once for them all.
	 */
	#reach(row: Candidate, project: string, now: number): Conversation[] {
		const connected = [...this.live.values()].filter(c => c.conn && !c.conn.closed && c.vouched && c.agentId !== row.from_agent);
		if (row.want_agent) {
			const wanted = this.live.get(row.want_agent);
			if (wanted?.conn && !wanted.conn.closed) return connected.includes(wanted) ? [wanted] : [];
			const agent = this.#agent(row.want_agent);
			if (!agent || !this.ended(agent.id, now)) return [];
			// Retired: any conversation of that person there. Offline: only one opened since the connection was lost, so
			// that whoever reopens within the grace period gets it when that ends.
			return connected.filter(c => c.memberId === agent.member_id && c.declared.includes(project) && (agent.retired_at !== null || c.openedAt >= agent.last_seen_at));
		}
		// A question for anyone that a person released keeps its person.
		if (row.anyone && !row.to_member) {
			const others = projectMembers(this.store.db, row.project_id).some(m => m.id !== row.from_member);
			return connected.filter(c => c.declared.includes(project) && (!others || c.memberId !== row.from_member) && isOnProject(this.store.db, c.memberId, row.project_id));
		}
		return connected.filter(c => c.memberId === row.to_member && c.declared.includes(project) && isOnProject(this.store.db, c.memberId, row.project_id));
	}

	/** Those of them this message could be offered to now. */
	#pool(row: Candidate, reach: readonly Conversation[], offers: ReadonlyMap<string, number>, now: number): Conversation[] {
		// The conversation a message names is never a way back to where it came from.
		let pool = reach.filter(c => (offers.get(c.agentId) ?? 0) < MAX_OPEN_OFFERS && (c.agentId === row.want_agent || !returnsHome(row, c)) && receivesMail(row, c));
		if (row.passed_agent) {
			const rest = pool.filter(c => c.agentId !== row.passed_agent);
			if (rest.length > 0 || (row.deadline ?? 0) > now) pool = rest;
		}
		return pool;
	}

	#best(row: DeliveryRow, pool: Conversation[], now: number): Conversation | undefined {
		const order = this.#order(row.issue);
		if (!row.anyone || pool.length < 2) return pool.sort(order)[0];

		// First the person, then their conversation.
		const asked = this.store.db.query<{ n: number }, [string, number, string]>(
			"SELECT count(*) AS n FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id WHERE d.anyone = 1 AND d.to_member = ? AND e.accepted_at > ? AND e.id <> ?",
		);
		const people = new Map<string, { issue: number; asked: number; typed: number; best: Conversation }>();
		for (const c of pool.sort(order)) {
			const issue = row.issue !== null && c.issue && issueText(c.issue) === row.issue ? 1 : 0;
			const person = people.get(c.memberId);
			if (person) person.typed = Math.max(person.typed, c.typedAt ?? -1);
			else people.set(c.memberId, { issue, asked: asked.get(c.memberId, now - ANYONE_WINDOW_MS, row.envelope_id)?.n ?? 0, typed: c.typedAt ?? -1, best: c });
		}
		return [...people.values()].sort((a, b) => b.issue - a.issue || a.asked - b.asked || b.typed - a.typed)[0]?.best;
	}

	/**
	 * Picks the best live conversation for a single newly-accepted delivery inside the SAME transaction as `accept()`.
	 * Eliminates a second `synchronous = FULL` write transaction and redundant `deliveryById` / `projects` scans on the hot path.
	 */
	offerSingleInTx(row: DeliveryRow, now: number): { holder: Conversation; attempt: number } | undefined {
		const db = this.store.db;
		if (row.mail_to !== null) {
			if (!mailHeads(db, row.from_member, now).has(row.envelope_id)) return undefined;
		}
		const reach = this.#reach(row, row.project, now);
		if (reach.length === 0) return undefined;
		const offers = openOffers(db);
		const pool = this.#pool(row, reach, offers, now);
		if (pool.length === 0) return undefined;
		const holder = this.#best(row, pool, now);
		if (!holder) return undefined;
		const attempt = offer(db, row.envelope_id, holder, now);
		return attempt === undefined ? undefined : { holder, attempt };
	}

	/**
	 * Offers what can be offered, in one transaction; the returned call sends the offers, so an `accepted` can go
	 * first. Who a destination means is looked up once, which keeps a long queue cheap.
	 */
	offerPending(rows: readonly Candidate[]): () => void {
		if (rows.length === 0) return () => {};
		const db = this.store.db;
		const now = this.store.now();
		const offers = openOffers(db);
		const heads = new Map<string, Set<string>>();
		const reached = new Map<string, Conversation[]>();
		const chosen: { row: DeliveryRow; holder: Conversation }[] = [];
		for (const c of rows) {
			// A fresh send passes only its own row here. It must not overtake mail already at the relay.
			if (c.mail_to !== null) {
				let first = heads.get(c.from_member);
				if (!first) heads.set(c.from_member, (first = mailHeads(db, c.from_member, now)));
				if (!first.has(c.envelope_id)) continue;
			}
			const key = `${c.to_member}|${c.project_id}|${c.want_agent}|${c.from_agent}|${c.anyone}`;
			let reach = reached.get(key);
			if (!reach) reached.set(key, (reach = this.#reach(c, this.projectNameOf(c.project_id), now)));
			const pool = this.#pool(c, reach, offers, now);
			if (pool.length === 0) continue;
			const row = deliveryById(db, c.envelope_id);
			const holder = row && this.#best(row, pool, now);
			if (!row || !holder) continue;
			chosen.push({ row, holder });
			offers.set(holder.agentId, (offers.get(holder.agentId) ?? 0) + 1);
		}
		if (chosen.length === 0) return () => {};
		const made = this.store.tx(at => chosen.map(({ row, holder }) => ({ row, holder, at, attempt: offer(db, row.envelope_id, holder, at) })));
		return () => {
			for (const { row, holder, at, attempt } of made) {
				if (attempt === undefined) continue;
				this.sendOffer(holder, row, attempt, at);
			}
		};
	}

	sendOffer(holder: Conversation, row: DeliveryRow, attempt: number, at: number): void {
		this.sendTo(holder.agentId, {
			t: "offer",
			released: row.released === 1 || undefined,
			delivery: row.envelope_id,
			attempt,
			kind: row.kind,
			sender: {
				member: memberName(this.store.db, row.from_member),
				address: row.from_address,
				device: row.from_device,
				project: row.from_project,
				on_project: row.on_project === 1,
			},
			to: row.to_text,
			reply_to: row.reply_to ?? undefined,
			hops: row.hops,
			age_s: Math.floor((at - row.accepted_at) / 1000),
		});
	}

	route(): void {
		if (this.stopped) return;
		const members: string[] = [];
		for (const [memberId, set] of this.liveByMember) {
			for (const c of set) {
				if (c.conn && !c.conn.closed) {
					members.push(memberId);
					break;
				}
			}
		}
		if (members.length > 0) this.offerPending(candidates(this.store.db, members, this.store.now()))();
	}

	/**
	 * Revokes a device and, unless `keepAdded`, every device that got in through it: a thief could have made a code
	 * and enrolled a second key before anyone noticed. Written beside the database first, so restoring an older copy
	 * of it cannot undo it. A device that `left` keeps what it added: nobody distrusts it.
	 */
	revoke(deviceId: string, actor: string, why: Removal = "removed", keepAdded = why === "left"): { removed: DeviceRow[]; kept: DeviceRow[] } {
		const db = this.store.db;
		const device = deviceById(db, deviceId);
		if (!device || device.revoked_at !== null) return { removed: [], kept: [] };
		const added = addedDevices(db, deviceId);
		const removed = keepAdded ? [device] : [device, ...added];
		for (const each of removed) this.#revoked.add(each.key);
		this.#writeTaken();
		const ids = new Set(removed.map(d => d.id));
		const gone = [...this.live.values()].filter(c => ids.has(c.deviceId));
		const joined = gone.flatMap(c => this.joined(c));
		const fx = new Effects();
		this.store.tx(now => {
			for (const id of ids) {
				db.query("UPDATE devices SET revoked_at = ?, revoked_why = ?, vouch_code = NULL, vouch_mac = NULL WHERE id = ?").run(now, why, id);
				db.query("UPDATE agents SET online = 0, offline_at = ?, retired_at = ?, last_seen_at = ? WHERE device_id = ?").run(now, now, now, id);
				db.query("UPDATE enroll_codes SET expires_at = ? WHERE made_by = ? AND device_id IS NULL").run(now, id);
				revokeDeliveries(db, fx, id, now, why === "left");
				audit(db, now, actor, why === "removed" ? "revoke" : why, id);
			}
			// One that is now the only one has nobody left to wait for.
			settleVouched(db, device.member_id);
			changedMail(db, device.member_id, now);
		});
		const because = why === "code_reused" ? "its join code was used a second time" : why === "left" ? "it left" : actor === "cli" ? "by command" : `by ${labelOf(db, actor)}`;
		this.log(`removed ${memberName(db, device.member_id)}'s ${removed.map(d => d.name).join(", ")}: ${because}`);
		for (const conversation of gone) {
			this.removeLive(conversation.agentId);
			const conn = conversation.conn;
			if (!conn) continue;
			// Already retired; the socket closing must not count as a connection lost.
			conn.conversation = undefined;
			this.send(conn, { t: "error", code: why === "code_reused" ? "code_reused" : "removed" });
			this.close(conn, CLOSE.revoked);
		}
		this.flush(fx);
		this.pushDevices(device.member_id);
		this.admit(device.member_id);
		this.markPresence(joined);
		this.route();
		this.emitEvent("machines");
		// A database that does not behave as this relay made it must not be reported as having done it.
		const still = removed.filter(each => deviceById(db, each.id)?.revoked_at === null);
		if (still.length > 0) {
			throw new Error(`the database did not record the removal of ${still.map(d => d.name).join(", ")}. They cannot connect while this relay runs; stop it and restore a good backup`);
		}
		return { removed, kept: keepAdded ? added : [] };
	}

	tick(): void {
		if (this.stopped) return;
		const db = this.store.db;
		const now = this.store.now();
		const retentionDue = now - this.#lastRetention >= 10 * MINUTE;
		const probe = tickProbe(db, now);
		if (probe.work || retentionDue) {
			this.commit((fx, at) => {
				sweep(db, fx, at);
				freeLimited(db, fx, at);
				if (eraseText(db, at)) this.#erased = true;
				if (retentionDue) {
					pruneEnvelopes(db, at);
					this.#lastRetention = at;
				}
			});
		}
		if (this.#erased && now - this.#checkpointed >= MINUTE) {
			this.#checkpointed = now;
			this.#erased = !this.store.checkpoint();
		}
		let graceExpired = false;
		for (const conversation of [...this.live.values()]) {
			if (conversation.conn || now - conversation.lostAt < GRACE_MS) continue;
			const joined = this.joined(conversation);
			this.removeLive(conversation.agentId);
			for (const project of joined) this.#dirty.set(project, "all");
			graceExpired = true;
		}
		if (graceExpired) this.syncWaiting();
		if (this.live.size > 0 && (probe.pending || probe.work || graceExpired)) this.route();
		this.flushPresence();
		this.quiet.flush(now);
		this.meter.flush();
		this.meter.maintain();
	}
}
