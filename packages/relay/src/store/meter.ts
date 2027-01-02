/**
 * Writes the numbers (docs/console.md, Metrics): what the relay sees happen and the batches the plugins add up. Events
 * wait in memory for the next tick and are written there in one transaction. Also keeps them: months after 13 months,
 * gone after four years, and a person's folded into the sums when they are deleted.
 */
import {
	AGENT_KINDS,
	type AgentKind,
	DAY,
	LEASE_MS,
	TOOL_KINDS,
	type ToolKind,
	type UsageBatch,
	type UsageMode,
	USAGE_MAX_AGE_S,
} from "@omp-mesh/protocol";
import { Calendar, monthStart } from "./days";
import type { Store } from "./db";

export const toolColumn = (kind: ToolKind): string => `tool_${kind}`;
export const agentColumn = (kind: AgentKind): string => `agent_${kind.replace("-", "_")}`;

/** The columns of `activity_days` that add up, without the tool and agent kinds. */
export const EVENT_COUNTS = [
	"open_s",
	"conversations",
	"prompts",
	"runs",
	"run_s",
	"started_by_message",
	"joined_by_message",
	"secrets",
	"gated",
	"sent",
	"received",
	"got_reply",
	"expired",
	"refused",
	"held",
	"limits",
	"same_issue",
] as const;
export type EventCount = (typeof EVENT_COUNTS)[number];
export const ACTIVITY_COUNTS: readonly string[] = [...EVENT_COUNTS, ...TOOL_KINDS.map(toolColumn), ...AGENT_KINDS.map(agentColumn)];
export const USAGE_COUNTS = ["calls", "input", "output", "cache_read", "cache_write", "cost_microusd", "unpriced"] as const;

/** The upper ends of the reply time steps, in seconds; one more step has none. */
export const REPLY_STEPS_S = [10, 30, 60, 120, 300, 900, 1800, 3600, 7200, 14_400, 28_800, 86_400] as const;

/** Days are kept as days this many months, then as months this many more. */
const DAY_MONTHS = 13;
const MONTH_MONTHS = 36;
/** A person's numbers go this long after they left. */
const LEFT_MS = 90 * DAY;
/** How long the last batch of a process is remembered: longer than a batch is counted at all. */
const BATCH_MS = (USAGE_MAX_AGE_S + 5 * 86_400) * 1000;

interface Table {
	name: string;
	keys: readonly string[];
	/** Columns that add up. */
	add: readonly string[];
	/** Columns a later write replaces. */
	keep?: readonly string[];
}

const TABLES = {
	activity: { name: "activity_days", keys: ["who", "project", "prim"], add: ACTIVITY_COUNTS },
	usage: { name: "usage_days", keys: ["who", "project", "prim", "model", "caused"], add: USAGE_COUNTS },
	reply: { name: "reply_days", keys: ["who", "project", "auto", "bucket"], add: ["n"] },
	exchange: { name: "exchange_days", keys: ["sender", "recipient", "project"], add: ["n"] },
	machine: { name: "machine_days", keys: ["who", "device"], add: [], keep: ["omp", "plugin", "system"] },
} satisfies Record<string, Table>;

/** `ON CONFLICT` of one table: sums add up, the first and last moment widen, the rest is replaced. */
function onConflict(table: Table, stamps: "widen" | "drop" | "none"): string {
	const sets = [
		...table.add.map(column => `${column} = ${column} + excluded.${column}`),
		...(table.keep ?? []).map(column => `${column} = excluded.${column}`),
		...(stamps === "widen"
			? ["first_at = coalesce(min(first_at, excluded.first_at), first_at, excluded.first_at)", "last_at = coalesce(max(last_at, excluded.last_at), last_at, excluded.last_at)"]
			: stamps === "drop"
				? ["first_at = NULL", "last_at = NULL"]
				: []),
	];
	return `ON CONFLICT(day, ${table.keys.join(", ")}) DO UPDATE SET ${sets.join(", ")}`;
}

const columns = (table: Table): string[] => ["day", ...table.keys, ...table.add, ...(table.keep ?? [])];

function insert(table: Table, stamped: boolean): string {
	const names = [...columns(table), ...(stamped ? ["first_at", "last_at"] : [])];
	return `INSERT INTO ${table.name}(${names.join(", ")}) VALUES(${names.map(() => "?").join(", ")}) ${onConflict(table, stamped ? "widen" : "none")}`;
}

const INSERT = {
	activity: insert(TABLES.activity, true),
	usage: insert(TABLES.usage, false),
	reply: insert(TABLES.reply, false),
	exchange: insert(TABLES.exchange, false),
	machine: insert(TABLES.machine, false),
};

/** Every day from `?1` to `?2`, for queries that look each day up by its key. */
export const DAYS = "WITH RECURSIVE days(day) AS (SELECT ?1 UNION ALL SELECT day + 1 FROM days WHERE day < ?2)";

/**
 * Adds rows of a table into other rows of it and leaves the sources to the caller to delete. `over` says what each
 * column becomes where it is not kept; a month's rows have no first and last moment.
 */
function move(table: Table, over: Partial<Record<string, string>>, from: string): string {
	const names = columns(table);
	const keys = ["day", ...table.keys];
	const exprs = names.map(name => over[name] ?? (table.add.includes(name) ? `sum(a.${name})` : `a.${name}`));
	const group = keys.map(name => names.indexOf(name) + 1).join(", ");
	return `INSERT INTO ${table.name}(${names.join(", ")}) SELECT ${exprs.join(", ")} FROM ${from} GROUP BY ${group} ${onConflict(table, table === TABLES.activity ? "drop" : "none")}`;
}

/** A conversation as the meter sees it. */
export interface Metered {
	agentId: string;
	memberId: string;
	/** The projects it serves that its person is on, by name. */
	joined: readonly string[];
	/** It has been counted as a conversation. */
	counted: boolean;
}

interface Entry {
	/** A project's id, or `""` for none. */
	project: string;
	prim: 0 | 1;
	counts: Partial<Record<string, number>>;
	at?: number;
}

/** What waits for the next write; what it returns runs after the commit. */
type Work = () => (() => void) | void;

export class Meter {
	readonly #store: Store;
	#mode: UsageMode = "people";
	#calendar!: Calendar;
	#pending: Work[] = [];
	#ids = new Map<string, number>();
	/** Up to when each person's, and each person's project's, open time has been counted. */
	#clocks = new Map<string, number>();
	/** Who has been told of which shared issue today. */
	#sameIssue = new Set<string>();
	/** The day the daily clean-up last ran, and the day up to which nothing waits to become months. */
	#cleaned = 0;
	#rolled = 0;
	#folding = false;

	constructor(store: Store) {
		this.#store = store;
		this.configure();
	}

	/** Reads the settings anew. */
	configure(): void {
		const row = this.#store.db.query<{ metrics: UsageMode; time_zone: string | null }, []>("SELECT metrics, time_zone FROM settings").get();
		if (!row) throw new Error("the relay database has no settings");
		this.#mode = row.metrics;
		this.#calendar = new Calendar(row.time_zone ?? "UTC");
		this.#cleaned = this.#rolled = 0;
		this.#folding = this.#store.db.query<{ folding: number | null }, []>("SELECT folding FROM meta").get()?.folding != null;
	}

	get mode(): UsageMode {
		return this.#mode;
	}

	get zone(): string {
		return this.#calendar.zone;
	}

	day(at: number = this.#store.now()): number {
		return this.#calendar.dayOf(at);
	}

	/** The first day still kept as a day. */
	firstDay(today: number = this.day()): number {
		return monthStart(today, DAY_MONTHS);
	}

	/** Writes everything that waits, in one transaction. */
	flush(): void {
		if (this.#pending.length === 0) return;
		const work = this.#pending.splice(0);
		const after: (() => void)[] = [];
		try {
			this.#store.tx(() => {
				for (const each of work) {
					const then = each();
					if (then) after.push(then);
				}
			});
		} catch (error) {
			// Ids made in the transaction are gone with it.
			this.#ids.clear();
			throw error;
		}
		for (const each of after) each();
	}

	/** A heartbeat of a conversation: time with it open, typing and work, and the conversation itself. */
	heartbeat(conversation: Metered, busy: boolean, typed_ago_s: number | undefined): void {
		const now = this.#store.now();
		const projects = this.projectIds(conversation.joined);
		const at = busy ? now : typed_ago_s !== undefined && typed_ago_s * 1000 <= LEASE_MS ? now - typed_ago_s * 1000 : undefined;
		const entries: Entry[] = [{ project: "", prim: 1, counts: { open_s: this.#elapsed(conversation.memberId, now) }, at }];
		for (const project of projects) entries.push({ project, prim: 0, counts: { open_s: this.#elapsed(`${conversation.memberId} ${project}`, now) }, at });
		this.#activity(this.day(at ?? now), conversation.memberId, entries);
		if (at === undefined || conversation.counted) return;
		conversation.counted = true;
		this.#pending.push(() => {
			this.#store.db.query("UPDATE agents SET counted = 1 WHERE id = ?").run(conversation.agentId);
		});
		this.count(conversation.memberId, projects, { conversations: 1 });
	}

	/** Seconds since this was last asked, if it was asked within the lease. */
	#elapsed(key: string, now: number): number {
		const last = this.#clocks.get(key);
		if (last === undefined || now - last > LEASE_MS) {
			this.#clocks.set(key, now);
			return 0;
		}
		const seconds = Math.floor((now - last) / 1000);
		this.#clocks.set(key, last + seconds * 1000);
		return seconds;
	}

	projectIds(names: readonly string[]): string[] {
		const by = this.#store.db.query<{ id: string }, [string]>("SELECT id FROM projects WHERE name = ?");
		return names.flatMap(name => by.get(name)?.id ?? []);
	}

	/** Something that happened once: the first project counts it in the sums, the others only in their own. */
	count(memberId: string, projects: readonly string[], counts: Partial<Record<string, number>>): void {
		this.#activity(this.day(), memberId, this.#once(projects, counts));
	}

	#once(projects: readonly string[], counts: Entry["counts"]): Entry[] {
		if (projects.length === 0) return [{ project: "", prim: 1, counts }];
		return projects.map((project, i) => ({ project, prim: i === 0 ? 1 : 0, counts }));
	}

	/** A shared issue is detected once a day for each person and issue. */
	sameIssue(conversation: Metered, issue: string): void {
		const key = `${this.day()} ${conversation.memberId} ${issue}`;
		if (this.#sameIssue.has(key)) return;
		this.#sameIssue.add(key);
		this.count(conversation.memberId, this.projectIds(conversation.joined), { same_issue: 1 });
	}

	/** A message of one person reached a conversation of another, or was answered by it. */
	delivered(sender: string, recipient: string, project: string): void {
		const day = this.day();
		this.#activity(day, recipient, [{ project, prim: 1, counts: { received: 1 } }]);
		this.#pending.push(() => {
			if (this.#mode !== "people") return;
			this.#store.db.query(INSERT.exchange).run(day, this.#person(sender), this.#person(recipient), this.#project(project), 1);
		});
	}

	/** A first reply: `got_reply` for who asked, and how long the one who replied took. */
	replied(sender: string, replier: string, project: string, took_ms: number, auto: boolean): void {
		const day = this.day();
		this.#activity(day, sender, [{ project, prim: 1, counts: { got_reply: 1 } }]);
		const step = REPLY_STEPS_S.findIndex(upto => took_ms <= upto * 1000);
		const bucket = step < 0 ? REPLY_STEPS_S.length : step;
		this.#pending.push(() => {
			const statement = this.#store.db.query(INSERT.reply);
			const id = this.#project(project);
			for (const who of this.#whos(replier, 1)) statement.run(day, who, id, auto ? 1 : 0, bucket, 1);
		});
	}

	/**
	 * A batch of one omp process. `done(true)` once it is counted, now or before; `done(false)` when the process is
	 * another machine's. Both only after the commit.
	 */
	batch(deviceId: string, memberId: string, frame: UsageBatch, done: (mine: boolean) => void): void {
		const now = this.#store.now();
		const day = this.day(now - Math.min(frame.age_s, USAGE_MAX_AGE_S) * 1000);
		this.#pending.push(() => {
			const db = this.#store.db;
			const last = db.query<{ device_id: string; seq: number }, [string]>("SELECT device_id, seq FROM usage_batches WHERE instance = ?").get(frame.instance);
			if (last && last.device_id !== deviceId) return () => done(false);
			if (!last || frame.seq > last.seq) {
				if (frame.age_s <= USAGE_MAX_AGE_S) this.#apply(day, deviceId, memberId, frame);
				db.query("INSERT INTO usage_batches(instance, device_id, seq, at) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(instance) DO UPDATE SET seq = ?3, at = ?4").run(frame.instance, deviceId, frame.seq, now);
			}
			return () => done(true);
		});
	}

	#apply(day: number, deviceId: string, memberId: string, frame: UsageBatch): void {
		const db = this.#store.db;
		// Only projects the person is on: a machine cannot put numbers on another's.
		const mine = db.query<{ id: string }, [string, string]>("SELECT p.id FROM projects p JOIN access a ON a.project_id = p.id WHERE p.name = ? AND a.member_id = ?");
		const projects = [...new Set(frame.projects.flatMap(name => mine.get(name, memberId)?.id ?? []))];
		const counts: Record<string, number> = {
			prompts: frame.prompts,
			runs: frame.runs,
			run_s: frame.run_s,
			started_by_message: frame.started,
			joined_by_message: frame.joined,
			secrets: frame.secrets,
			gated: frame.gated,
		};
		for (const { kind, n } of frame.tools) counts[toolColumn(kind)] = (counts[toolColumn(kind)] ?? 0) + n;
		for (const { kind, n } of frame.agents) counts[agentColumn(kind)] = (counts[agentColumn(kind)] ?? 0) + n;
		if (Object.values(counts).some(n => n > 0)) this.#writeActivity(day, memberId, this.#once(projects, counts));

		if (frame.models.length > 0) {
			const statement = db.query(INSERT.usage);
			for (const { project, prim } of this.#once(projects, {})) {
				const id = this.#project(project);
				for (const who of this.#whos(memberId, prim)) {
					for (const m of frame.models) {
						statement.run(day, who, id, prim, this.#model(m.model), m.caused ? 1 : 0, m.calls, m.input, m.output, m.cache_read, m.cache_write, m.cost_microusd, m.unpriced);
					}
				}
			}
		}
		if (this.#mode === "people" && (frame.omp || frame.plugin || frame.system)) {
			const name = db.query<{ name: string }, [string]>("SELECT name FROM devices WHERE id = ?").get(deviceId)?.name ?? "";
			db.query(INSERT.machine).run(day, this.#person(memberId), this.#id("device", deviceId, name), frame.omp ?? null, frame.plugin ?? null, frame.system ?? null);
		}
	}

	#activity(day: number, memberId: string, entries: readonly Entry[]): void {
		this.#pending.push(() => this.#writeActivity(day, memberId, entries));
	}

	#writeActivity(day: number, memberId: string, entries: readonly Entry[]): void {
		const statement = this.#store.db.query(INSERT.activity);
		for (const { project, prim, counts, at } of entries) {
			if (at === undefined && !Object.values(counts).some(n => n)) continue;
			const id = this.#project(project);
			for (const who of this.#whos(memberId, prim)) {
				// When somebody typed is nobody's business but their own.
				const stamp = who > 0 ? (at ?? null) : null;
				statement.run(day, who, id, prim, ...ACTIVITY_COUNTS.map(column => counts[column] ?? 0), stamp, stamp);
			}
		}
	}

	/**
	 * Under whom a row of this person's is written: theirs, or with only groups recorded nobody's and, where the row
	 * counts in sums, each of their teams'.
	 */
	#whos(memberId: string, prim: 0 | 1): number[] {
		if (this.#mode === "people") return [this.#person(memberId)];
		return [0, ...(prim ? this.#teams(memberId).map(team => -team) : [])];
	}

	#teams(memberId: string): number[] {
		return this.#store.db
			.query<{ id: string; name: string }, [string]>("SELECT t.id, t.name FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.member_id = ?")
			.all(memberId)
			.map(team => this.#id("team", team.id, team.name));
	}

	#person(memberId: string): number {
		return this.#id("person", memberId, () => this.#store.db.query<{ name: string }, [string]>("SELECT name FROM members WHERE id = ?").get(memberId)?.name);
	}

	#project(id: string): number {
		if (id === "") return 0;
		return this.#id("project", id, () => this.#store.db.query<{ name: string }, [string]>("SELECT name FROM projects WHERE id = ?").get(id)?.name);
	}

	/** Names are free for a machine to choose, so only so many are kept apart. */
	#model(name: string): number {
		const known = this.#ids.get(`model ${name}`);
		if (known !== undefined) return known;
		const count = this.#store.db.query<{ n: number }, []>("SELECT count(*) AS n FROM metric_ids WHERE kind = 'model'").get()?.n ?? 0;
		const exists = this.#store.db.query("SELECT 1 FROM metric_ids WHERE kind = 'model' AND ref = ?").get(name) !== null;
		const kept = exists || count < 2000 ? name : "other";
		return this.#id("model", kept, kept);
	}

	#id(kind: "person" | "team" | "project" | "device" | "model", ref: string, name: string | (() => string | undefined)): number {
		const key = `${kind} ${ref}`;
		let id = this.#ids.get(key);
		if (id !== undefined) return id;
		const db = this.#store.db;
		id = db.query<{ id: number }, [string, string]>("SELECT id FROM metric_ids WHERE kind = ? AND ref = ?").get(kind, ref)?.id;
		if (id === undefined) {
			const label = typeof name === "string" ? name : (name() ?? "");
			id = db.query<{ id: number }, [string, string, string]>("INSERT INTO metric_ids(kind, ref, name) VALUES(?, ?, ?) RETURNING id").get(kind, ref, label)?.id ?? 0;
		}
		this.#ids.set(key, id);
		return id;
	}

	/**
	 * Once a day: what is too old goes, what left long ago is folded into the sums. Then one day at a time, so that no
	 * message waits: per person into the sums after a switch to only groups, else into months.
	 */
	maintain(): void {
		const now = this.#store.now();
		const today = this.day(now);
		if (this.#cleaned !== today) {
			this.#store.tx(() => {
				const db = this.#store.db;
				const end = monthStart(today, DAY_MONTHS + MONTH_MONTHS);
				for (const table of Object.values(TABLES)) db.query(`DELETE FROM ${table.name} WHERE day < ?`).run(end);
				db.query("DELETE FROM usage_batches WHERE at < ?").run(now - BATCH_MS);
				const left = db
					.query<{ ref: string }, [number]>("SELECT i.ref FROM metric_ids i JOIN members m ON m.id = i.ref WHERE i.kind = 'person' AND m.removed_at <= ?")
					.all(now - LEFT_MS);
				if (left.length > 0) this.fold(left.map(row => row.ref));
				this.#sameIssue.clear();
			});
			this.#cleaned = today;
		}
		// Months wait meanwhile: they would take rows per person back among days already done.
		if (this.#foldOneDay()) return;
		if (this.#rolled !== today && !this.#rollUp(this.firstDay(today))) this.#rolled = today;
	}

	/** The first and the last day anything is recorded for. */
	#span(): { first: number; last: number } | undefined {
		let span: { first: number; last: number } | undefined;
		for (const table of Object.values(TABLES)) {
			// Asked apart, each end is one look at the key; asked together, the whole table is read.
			const { first, last } = this.#store.db
				.query<{ first: number | null; last: number | null }, []>(`SELECT (SELECT min(day) FROM ${table.name}) AS first, (SELECT max(day) FROM ${table.name}) AS last`)
				.get() ?? { first: null, last: null };
			if (first === null || last === null) continue;
			span = span ? { first: Math.min(span.first, first), last: Math.max(span.last, last) } : { first, last };
		}
		return span;
	}

	/**
	 * Starts taking everything per person into the sums: today's at once, earlier days one at a time by
	 * {@link maintain}. Call inside the transaction that switches to only groups, after {@link flush}.
	 */
	foldEveryone(): void {
		const span = this.#span();
		if (!span) return;
		const today = this.day();
		if (span.last >= today) this.#foldDays(today, span.last);
		if (span.first < today) {
			this.#store.db.query("UPDATE meta SET folding = ?, folding_to = ?").run(span.first, today - 1);
			this.#folding = true;
		} else this.#forgetPeople();
	}

	/** One day of what {@link foldEveryone} left; false when nothing waits. */
	#foldOneDay(): boolean {
		if (!this.#folding) return false;
		const db = this.#store.db;
		const waiting = db.query<{ folding: number | null; folding_to: number }, []>("SELECT folding, folding_to FROM meta").get();
		if (waiting?.folding == null) {
			this.#folding = false;
			return false;
		}
		let day: number | undefined;
		for (const table of Object.values(TABLES)) {
			const next = db.query<{ day: number | null }, [number, number]>(`SELECT min(day) AS day FROM ${table.name} WHERE day >= ? AND day <= ?`).get(waiting.folding, waiting.folding_to)?.day;
			if (next != null && (day === undefined || next < day)) day = next;
		}
		this.#store.tx(() => {
			if (day !== undefined) this.#foldDays(day, day);
			const next = day === undefined || day >= waiting.folding_to ? null : day + 1;
			db.query("UPDATE meta SET folding = ?").run(next);
			if (next === null) {
				this.#folding = false;
				this.#forgetPeople();
			}
		});
		return true;
	}

	/** With only groups recorded, no id stands for a person any more. */
	#forgetPeople(): void {
		const row = this.#store.db.query<{ metrics: UsageMode }, []>("SELECT metrics FROM settings").get();
		if (row?.metrics !== "groups") return;
		this.#store.db.query("DELETE FROM metric_ids WHERE kind = 'person'").run();
		for (const key of this.#ids.keys()) if (key.startsWith("person ")) this.#ids.delete(key);
	}

	/** Moves the oldest day before `end` into its month; false when none is left. */
	#rollUp(end: number): boolean {
		const db = this.#store.db;
		const done = db.query<{ rolled: number }, []>("SELECT rolled FROM meta").get()?.rolled ?? 0;
		let day: number | undefined;
		for (const table of Object.values(TABLES)) {
			const next = db.query<{ day: number | null }, [number, number]>(`SELECT min(day) AS day FROM ${table.name} WHERE day > ? AND day < ?`).get(done, end)?.day;
			if (next != null && (day === undefined || next < day)) day = next;
		}
		if (day === undefined) return false;
		const month = monthStart(day);
		this.#store.tx(() => {
			// The first of a month is where its month goes: it is there already.
			if (day !== month) {
				for (const table of Object.values(TABLES)) {
					db.query(move(table, { day: "?2" }, `${table.name} a WHERE a.day = ?1`)).run(day, month);
					db.query(`DELETE FROM ${table.name} WHERE day = ?`).run(day);
				}
			}
			db.query("UPDATE meta SET rolled = ?").run(day);
		});
		return true;
	}

	/**
	 * Takes these people's numbers away: what adds up stays as nobody's and as their teams', the rest goes. `upto`
	 * leaves later days alone. Call inside a transaction, after {@link flush}.
	 */
	fold(members: readonly string[], upto?: number): void {
		const db = this.#store.db;
		const people = db
			.query<{ id: number; ref: string }, [string]>("SELECT id, ref FROM metric_ids WHERE kind = 'person' AND ref IN (SELECT value FROM json_each(?))")
			.all(JSON.stringify(members));
		const span = this.#span();
		if (people.length === 0 || !span) return;
		this.#mapTeams(people);
		const ids = JSON.stringify(people.map(person => person.id));
		const last = Math.min(span.last, upto ?? span.last);
		// Their rows are looked up by day and person.
		this.#intoSums(`${DAYS} `, "a.day IN (SELECT day FROM days) AND a.who IN (SELECT value FROM json_each(?3))", [span.first, last, ids]);
		// What another did with them stays the other's, without the name.
		const gone = (column: string) => `CASE WHEN a.${column} IN (SELECT value FROM json_each(?3)) THEN 0 ELSE a.${column} END`;
		const either = "a.day IN (SELECT day FROM days) AND (a.sender IN (SELECT value FROM json_each(?3)) OR a.recipient IN (SELECT value FROM json_each(?3)))";
		db.query(`${DAYS} ${move(TABLES.exchange, { sender: gone("sender"), recipient: gone("recipient") }, `exchange_days a WHERE ${either}`)}`).run(span.first, last, ids);
		db.query(`${DAYS} DELETE FROM exchange_days AS a WHERE ${either}`).run(span.first, last, ids);
		db.query("DELETE FROM exchange_days WHERE day BETWEEN ? AND ? AND sender = 0 AND recipient = 0").run(span.first, last);
		db.query("DELETE FROM metric_ids WHERE id IN (SELECT value FROM json_each(?))").run(ids);
		for (const person of people) this.#ids.delete(`person ${person.ref}`);
	}

	/** Everyone's rows of some days into the sums. */
	#foldDays(from: number, to: number): void {
		const db = this.#store.db;
		this.#mapTeams(db.query<{ id: number; ref: string }, []>("SELECT id, ref FROM metric_ids WHERE kind = 'person'").all());
		this.#intoSums("", "a.day BETWEEN ?1 AND ?2 AND a.who > 0", [from, to]);
		db.query("DELETE FROM exchange_days WHERE day BETWEEN ? AND ?").run(from, to);
	}

	/** Which teams each of these people's numbers also go to, in a table the moves can look each row up in. */
	#mapTeams(people: readonly { id: number; ref: string }[]): void {
		const db = this.#store.db;
		db.run("CREATE TEMP TABLE IF NOT EXISTS fold_teams(who INTEGER NOT NULL, team INTEGER NOT NULL, PRIMARY KEY(who, team)) WITHOUT ROWID");
		db.run("DELETE FROM fold_teams");
		const insert = db.query("INSERT OR IGNORE INTO fold_teams(who, team) VALUES(?, ?)");
		for (const person of people) for (const team of this.#teams(person.ref)) insert.run(person.id, team);
	}

	/** Moves the rows `where` picks into nobody's and, where they count in sums, their teams'; machines just go. */
	#intoSums(head: string, where: string, params: (string | number)[]): void {
		const run = (sql: string) => this.#store.db.query(sql).run(...params);
		for (const table of [TABLES.activity, TABLES.usage, TABLES.reply]) {
			const counted = table === TABLES.reply ? "" : " AND a.prim = 1";
			run(`${head}${move(table, { who: "0" }, `${table.name} a WHERE ${where}`)}`);
			// `CROSS JOIN` so that the rows are walked and their teams looked up, not the other way round.
			run(`${head}${move(table, { who: "-t.team" }, `${table.name} a CROSS JOIN fold_teams t ON t.who = a.who WHERE ${where}${counted}`)}`);
			run(`${head}DELETE FROM ${table.name} AS a WHERE ${where}`);
		}
		run(`${head}DELETE FROM machine_days AS a WHERE ${where}`);
	}
}
