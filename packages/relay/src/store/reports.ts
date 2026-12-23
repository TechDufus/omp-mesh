/**
 * Sums the numbers for a report. Runs on a thread of its own with a read-only connection, so that no report holds up a
 * message. Who may see what is decided before it is asked; this only leaves out what a sum of too few would tell.
 */
import type { Database } from "bun:sqlite";
import { AGENT_KINDS, TOOL_KINDS } from "@omp-mesh/protocol";
import type { MetricsNumbers, MetricsReport } from "@omp-mesh/api";
import { dateOf, monthStart } from "./days";
import { ACTIVITY_COUNTS, agentColumn, DAYS, EVENT_COUNTS, REPLY_STEPS_S, toolColumn, USAGE_COUNTS } from "./meter";

/** Whose rows: metric ids of people, teams negated; one project's; or else everyone's. */
export interface Scope {
	who?: number[];
	project?: number;
}

/** Days, both ends included, as day numbers. */
export interface Range {
	from: number;
	to: number;
}

export interface Periods {
	current: Range;
	before: Range;
	/** The first day still kept as a day; earlier ones are months, on their first. */
	firstDay: number;
}

export interface DetailQuery extends Periods {
	kind: "detail";
	scope: Scope;
	/**
	 * Days on which fewer people were at work, a model on a day fewer used it, and a project fewer worked on are left
	 * out. 0 leaves all in.
	 */
	minimum: number;
	/** The one person whose exchanges and machines are added. */
	person?: number;
	/** Break down by project; a project's own report has nothing to break down. */
	byProject: boolean;
}

export type TableQuery = Periods & { kind: "table" } & (
		| { by: "who" | "project" }
		/** One row for each set, such as a team's people. */
		| { by: "sets"; sets: { key: number; scope: Scope }[]; minimum: number }
	);

export type ReportQuery = DetailQuery | TableQuery;

export type Detail = Pick<
	MetricsReport,
	"totals" | "before" | "active_days" | "days" | "models" | "model_days" | "tools" | "agents" | "replies" | "auto_reply_median_s" | "reply_median_s" | "machines"
> & {
	/** `ref` is the project's or person's id; absent for one that is gone. */
	projects: (MetricsNumbers & { ref?: string; name: string })[];
	exchanged: { ref?: string; name: string; to_them: number; from_them: number }[];
	/** False when a minimum is asked for and no day of the range has that many people. */
	qualified: boolean;
};

export interface Row {
	key: number;
	totals: MetricsNumbers;
	before: MetricsNumbers;
	active_days: number;
	last_at?: number;
	/** The project's or person's id, absent for one that is gone, and its name; only when summed by who or project. */
	ref?: string;
	name?: string;
	qualified?: boolean;
}

type Sums = Record<string, number>;
type Param = string | number;

const ACTIVITY_SUMS = ACTIVITY_COUNTS.map(column => `sum(a.${column}) AS ${column}`).join(", ");
const USAGE_SUMS = USAGE_COUNTS.map(column => `sum(a.${column}) AS ${column}`).join(", ");
/** A row of somebody at work, rather than of an open laptop or of what others did to them. */
const AT_WORK = `(a.first_at IS NOT NULL OR ${["conversations", "prompts", "runs", "run_s", "sent", ...TOOL_KINDS.map(toolColumn)].map(column => `a.${column}`).join(" + ")} > 0)`;
const TOOL_COLUMNS = TOOL_KINDS.map(toolColumn);
const AGENT_COLUMNS = AGENT_KINDS.map(agentColumn);
/** What the usage columns are called in an answer. */
const USAGE_FIELDS = {
	calls: "calls",
	input: "input_tokens",
	output: "output_tokens",
	cache_read: "cache_read_tokens",
	cache_write: "cache_write_tokens",
	cost_microusd: "cost_microusd",
	unpriced: "unpriced_calls",
} as const;

export function zero(): MetricsNumbers {
	const out: Sums = { tool_calls: 0, subagents: 0 };
	for (const column of EVENT_COUNTS) out[column] = 0;
	for (const field of Object.values(USAGE_FIELDS)) out[field] = 0;
	// The names above are exactly the fields of the answer, which `dispatch` checks.
	return out as MetricsNumbers;
}

function addActivity(into: MetricsNumbers, row: Sums): void {
	for (const column of EVENT_COUNTS) into[column] += row[column] ?? 0;
	for (const column of TOOL_COLUMNS) into.tool_calls += row[column] ?? 0;
	for (const column of AGENT_COLUMNS) into.subagents += row[column] ?? 0;
}

function addUsage(into: MetricsNumbers, row: Sums): void {
	for (const column of USAGE_COUNTS) into[USAGE_FIELDS[column]] += row[column] ?? 0;
}

function add(into: MetricsNumbers, other: MetricsNumbers): void {
	for (const key of Object.keys(into) as (keyof MetricsNumbers)[]) into[key] += other[key];
}

/**
 * The `FROM … WHERE` of one table over some days of a scope. Rows of named people are looked up by day and person,
 * everyone's by the range. `totals` keeps to the rows that count in sums, which a project's do not need to.
 */
function select(table: string, scope: Scope, days: Range | number[], totals: boolean): { head: string; from: string; params: Param[] } {
	const params: Param[] = [];
	const where: string[] = [];
	let head = "";
	const next = (value: Param): string => `?${params.push(value)}`;
	if (Array.isArray(days)) where.push(`a.day IN (SELECT value FROM json_each(${next(JSON.stringify(days))}))`);
	else if (scope.who) {
		next(days.from);
		next(days.to);
		head = `${DAYS} `;
		where.push("a.day IN (SELECT day FROM days)");
	} else where.push(`a.day BETWEEN ${next(days.from)} AND ${next(days.to)}`);
	if (table !== "exchange_days") {
		where.push(scope.who ? `a.who IN (SELECT value FROM json_each(${next(JSON.stringify(scope.who))}))` : "a.who >= 0");
		if (scope.project !== undefined) where.push(`a.project = ${next(scope.project)}`);
		else if (totals && table !== "reply_days" && table !== "machine_days") where.push("a.prim = 1");
	}
	return { head, from: `FROM ${table} a WHERE ${where.join(" AND ")}`, params };
}

function all(db: Database, sql: string, params: Param[]): Sums[] {
	return db.query<Sums, Param[]>(sql).all(...params);
}

/**
 * The cells in which at least `minimum` people were at work: days of the scope, or with `byProject` days of each project
 * in it. A sum for somebody who is no admin is made of such cells only.
 */
function crowded(db: Database, scope: Scope, days: Range | number[], minimum: number, byProject: boolean): Sums[] {
	// A project's sum takes its rows whether or not they count in the others.
	const activity = select("activity_days", scope, days, !byProject);
	const usage = select("usage_days", scope, days, !byProject);
	const keys = byProject ? "a.day, a.project" : "a.day";
	const columns = byProject ? "day, project" : "day";
	const kept = byProject ? " AND a.project > 0" : "";
	// Both halves bind the same parameters, in the same order.
	const sql = `${activity.head}SELECT ${columns} FROM (SELECT ${keys}, a.who ${activity.from}${kept} AND a.who > 0 AND ${AT_WORK}
		UNION SELECT ${keys}, a.who ${usage.from}${kept} AND a.who > 0 AND a.calls > 0) GROUP BY ${columns} HAVING count(*) >= ?${activity.params.length + 1}`;
	return all(db, sql, [...activity.params, minimum]);
}

interface DaySums {
	numbers: MetricsNumbers;
	tools: Sums;
	worked: boolean;
	first_at?: number;
	last_at?: number;
}

/** Day by day what a scope did, and on which days anything may be told. */
function series(db: Database, scope: Scope, range: Range, minimum: number): { days: Map<number, DaySums>; only: number[] | undefined; totals: MetricsNumbers; worked: number; tools: Sums } {
	const only = minimum > 0 ? crowded(db, scope, range, minimum, false).map(row => row.day) : undefined;
	const days = new Map<number, DaySums>();
	const at = (day: number): DaySums => {
		let found = days.get(day);
		if (!found) days.set(day, (found = { numbers: zero(), tools: {}, worked: false }));
		return found;
	};
	const activity = select("activity_days", scope, only ?? range, true);
	const rows = db
		.query<Sums & { first_at: number | null; last_at: number | null }, Param[]>(
			`${activity.head}SELECT a.day AS day, ${ACTIVITY_SUMS}, min(a.first_at) AS first_at, max(a.last_at) AS last_at, max(${AT_WORK}) AS worked ${activity.from} GROUP BY a.day`,
		)
		.all(...activity.params);
	for (const row of rows) {
		const day = at(row.day);
		addActivity(day.numbers, row);
		day.tools = row;
		day.worked = row.worked === 1;
		day.first_at = row.first_at ?? undefined;
		day.last_at = row.last_at ?? undefined;
	}
	const usage = select("usage_days", scope, only ?? range, true);
	for (const row of all(db, `${usage.head}SELECT a.day AS day, ${USAGE_SUMS} ${usage.from} GROUP BY a.day`, usage.params)) {
		const day = at(row.day);
		addUsage(day.numbers, row);
		day.worked ||= row.calls > 0;
	}
	const totals = zero();
	const tools: Sums = {};
	let worked = 0;
	for (const day of days.values()) {
		add(totals, day.numbers);
		if (day.worked) worked++;
		for (const column of [...TOOL_COLUMNS, ...AGENT_COLUMNS]) tools[column] = (tools[column] ?? 0) + (day.tools[column] ?? 0);
	}
	return { days, only, totals, worked, tools };
}

/** What `metric_ids` stands for: the id it has now, absent once it is gone, and its name. */
function named(db: Database, id: number): { ref?: string; name: string } {
	const row = db.query<{ kind: string; ref: string; name: string }, [number]>("SELECT kind, ref, name FROM metric_ids WHERE id = ?").get(id);
	if (!row) return { name: "" };
	const table = row.kind === "person" ? "members" : row.kind === "project" ? "projects" : row.kind === "device" ? "devices" : undefined;
	if (!table) return { ref: row.ref, name: row.name };
	const now = db.query<{ name: string }, [string]>(`SELECT name FROM ${table} WHERE id = ?`).get(row.ref);
	return now ? { ref: row.ref, name: now.name } : { name: row.name };
}

function byProject(db: Database, query: DetailQuery, only: number[] | undefined): Detail["projects"] {
	const days = only ?? query.current;
	// A day on which too few worked on a project is in no sum of it, however long the range.
	const told = query.minimum > 0 ? new Set(crowded(db, query.scope, days, query.minimum, true).map(cell => `${cell.day} ${cell.project}`)) : undefined;
	const group = told ? "a.day, a.project" : "a.project";
	const found = new Map<number, MetricsNumbers>();
	const collect = (table: string, sums: string, into: (numbers: MetricsNumbers, row: Sums) => void) => {
		const rows = select(table, query.scope, days, false);
		for (const row of all(db, `${rows.head}SELECT ${group}, ${sums} ${rows.from} AND a.project > 0 GROUP BY ${group}`, rows.params)) {
			if (told && !told.has(`${row.day} ${row.project}`)) continue;
			let numbers = found.get(row.project);
			if (!numbers) found.set(row.project, (numbers = zero()));
			into(numbers, row);
		}
	};
	collect("activity_days", ACTIVITY_SUMS, addActivity);
	collect("usage_days", USAGE_SUMS, addUsage);
	return [...found].map(([id, numbers]) => ({ ...named(db, id), ...numbers })).sort((a, b) => b.open_s - a.open_s || a.name.localeCompare(b.name));
}

/**
 * What each model was used for, over the range and on each of the `dates` that are told. Both are added up from the
 * same cells of one day, model and `caused`, and a cell too few people used is in neither: so the two agree, and no
 * longer range tells what a shorter one holds back.
 */
function models(db: Database, query: DetailQuery, only: number[] | undefined, dates: ReadonlySet<string>): Pick<Detail, "models" | "model_days"> {
	const usage = select("usage_days", query.scope, only ?? query.current, true);
	// Counting people costs, and only a minimum asks for it.
	const people = query.minimum > 0 ? ", count(DISTINCT CASE WHEN a.who > 0 THEN a.who END) AS people" : "";
	const cells = all(db, `${usage.head}SELECT a.day AS day, a.model AS model, a.caused AS caused, ${USAGE_SUMS}${people} ${usage.from} GROUP BY a.day, a.model, a.caused`, usage.params);
	const names = new Map<number, string>();
	const whole = new Map<string, Detail["models"][number]>();
	const daily = new Map<string, Detail["model_days"][number]>();
	for (const cell of cells) {
		if (query.minimum > 0 && cell.people < query.minimum) continue;
		let model = names.get(cell.model);
		if (model === undefined) names.set(cell.model, (model = named(db, cell.model).name));
		const key = `${cell.model} ${cell.caused}`;
		let row = whole.get(key);
		if (!row) {
			row = { model, caused: cell.caused === 1, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_microusd: 0, unpriced_calls: 0 };
			whole.set(key, row);
		}
		for (const column of USAGE_COUNTS) row[USAGE_FIELDS[column]] += cell[column];
		const date = dateOf(cell.day);
		if (!dates.has(date)) continue;
		let entry = daily.get(`${date} ${cell.model}`);
		if (!entry) daily.set(`${date} ${cell.model}`, (entry = { date, model, calls: 0, tokens: 0, cost_microusd: 0 }));
		entry.calls += cell.calls;
		entry.tokens += cell.input + cell.output + cell.cache_read + cell.cache_write;
		entry.cost_microusd += cell.cost_microusd;
	}
	return {
		models: [...whole.values()].sort((a, b) => b.cost_microusd - a.cost_microusd || b.calls - a.calls || a.model.localeCompare(b.model) || Number(a.caused) - Number(b.caused)),
		model_days: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model)),
	};
}

/** The upper end of the step the middle reply is in; absent without replies and in the step that has none. */
function median(steps: number[]): number | undefined {
	const count = steps.reduce((sum, n) => sum + n, 0);
	let seen = 0;
	for (const [step, n] of steps.entries()) {
		seen += n;
		if (count > 0 && seen * 2 >= count) return REPLY_STEPS_S[step];
	}
	return undefined;
}

function replies(db: Database, query: DetailQuery, only: number[] | undefined): Pick<Detail, "replies" | "auto_reply_median_s" | "reply_median_s"> {
	const scope = select("reply_days", query.scope, only ?? query.current, false);
	const auto = Array.from({ length: REPLY_STEPS_S.length + 1 }, () => 0);
	const other = auto.slice();
	for (const row of all(db, `${scope.head}SELECT a.auto AS auto, a.bucket AS bucket, sum(a.n) AS n ${scope.from} GROUP BY a.auto, a.bucket`, scope.params)) {
		(row.auto ? auto : other)[row.bucket] += row.n;
	}
	return {
		replies: auto.map((n, step) => ({ upto_s: REPLY_STEPS_S[step], auto: n, other: other[step] })),
		auto_reply_median_s: median(auto),
		reply_median_s: median(other),
	};
}

function exchanged(db: Database, person: number, range: Range): Detail["exchanged"] {
	const rows = db
		.query<{ sender: number; recipient: number; n: number }, [number, number, number]>(
			"SELECT sender, recipient, sum(n) AS n FROM exchange_days WHERE day BETWEEN ?1 AND ?2 AND (sender = ?3 OR recipient = ?3) GROUP BY sender, recipient",
		)
		.all(range.from, range.to, person);
	const others = new Map<number, { to_them: number; from_them: number }>();
	for (const row of rows) {
		const other = row.sender === person ? row.recipient : row.sender;
		let entry = others.get(other);
		if (!entry) others.set(other, (entry = { to_them: 0, from_them: 0 }));
		if (row.sender === person) entry.to_them += row.n;
		else entry.from_them += row.n;
	}
	return [...others]
		.map(([id, counts]) => ({ ...(id === 0 ? { name: "someone whose numbers were deleted" } : named(db, id)), ...counts }))
		.sort((a, b) => b.to_them + b.from_them - a.to_them - a.from_them || a.name.localeCompare(b.name));
}

function machines(db: Database, person: number, range: Range): Detail["machines"] {
	const rows = db
		.query<{ device: number; day: number; omp: string | null; plugin: string | null; system: string | null }, [number, number, number]>(
			`${DAYS} SELECT a.device, a.day, a.omp, a.plugin, a.system FROM machine_days a WHERE a.day IN (SELECT day FROM days) AND a.who = ?3 ORDER BY a.day`,
		)
		.all(range.from, range.to, person);
	// The latest day of each says what it runs now.
	const latest = new Map(rows.map(row => [row.device, row]));
	const ids = db.query<{ ref: string; name: string }, [number]>("SELECT ref, name FROM metric_ids WHERE id = ?");
	return [...latest.values()].map(row => {
		const device = ids.get(row.device);
		return {
			id: device?.ref ?? "",
			name: device?.name ?? "",
			omp: row.omp ?? undefined,
			plugin: row.plugin ?? undefined,
			system: row.system ?? undefined,
			last_day: dateOf(row.day),
		};
	});
}

/** One entry for each day of the range that may be told; a month is one entry on its first day. */
function dayList(found: Map<number, DaySums>, only: number[] | undefined, query: DetailQuery): Detail["days"] {
	const out: Detail["days"] = [];
	const shown = only && new Set(only);
	for (let day = query.current.from; day <= query.current.to; day++) {
		if (day < query.firstDay && day !== monthStart(day)) continue;
		if (shown && !shown.has(day)) continue;
		const sums = found.get(day);
		// When somebody typed is told only of one person.
		const stamps = query.person === undefined ? {} : { first_at: sums?.first_at, last_at: sums?.last_at };
		out.push({ date: dateOf(day), ...stamps, ...(sums?.numbers ?? zero()) });
	}
	return out;
}

function detail(db: Database, query: DetailQuery): Detail {
	const now = series(db, query.scope, query.current, query.minimum);
	const before = series(db, query.scope, query.before, query.minimum);
	const { only } = now;
	const days = dayList(now.days, only, query);
	return {
		totals: now.totals,
		before: before.totals,
		active_days: now.worked,
		days,
		...models(db, query, only, new Set(days.map(day => day.date))),
		tools: TOOL_KINDS.map(kind => ({ kind, n: now.tools[toolColumn(kind)] ?? 0 })).filter(each => each.n > 0),
		agents: AGENT_KINDS.map(kind => ({ kind, n: now.tools[agentColumn(kind)] ?? 0 })).filter(each => each.n > 0),
		projects: query.byProject ? byProject(db, query, only) : [],
		...replies(db, query, only),
		exchanged: query.person === undefined ? [] : exchanged(db, query.person, query.current),
		machines: query.person === undefined ? [] : machines(db, query.person, query.current),
		qualified: only === undefined || only.length > 0,
	};
}

/** Every person's or project's row from one pass over each table. */
function grouped(db: Database, query: Periods, by: "who" | "project"): Row[] {
	const found = new Map<number, Row>();
	const at = (key: number): Row => {
		let row = found.get(key);
		if (!row) found.set(key, (row = { key, totals: zero(), before: zero(), active_days: 0 }));
		return row;
	};
	const where = by === "who" ? "a.who > 0 AND a.prim = 1" : "a.who >= 0 AND a.project > 0";
	const params: Param[] = [query.before.from, query.current.to, query.current.from];
	const period = "FROM %t a WHERE a.day BETWEEN ?1 AND ?2 AND";
	const activity = `SELECT a.${by} AS key, a.day >= ?3 AS current, ${ACTIVITY_SUMS}, count(DISTINCT CASE WHEN ${AT_WORK} THEN a.day END) AS worked,
		max(a.last_at) AS last_at ${period.replace("%t", "activity_days")} ${where} GROUP BY key, current`;
	for (const row of all(db, activity, params)) {
		const entry = at(row.key);
		addActivity(row.current ? entry.totals : entry.before, row);
		if (!row.current) continue;
		entry.active_days = row.worked;
		if (by === "who" && row.last_at) entry.last_at = row.last_at;
	}
	for (const row of all(db, `SELECT a.${by} AS key, a.day >= ?3 AS current, ${USAGE_SUMS} ${period.replace("%t", "usage_days")} ${where} GROUP BY key, current`, params)) {
		const entry = at(row.key);
		addUsage(row.current ? entry.totals : entry.before, row);
	}
	return [...found.values()].map(row => ({ ...row, ...named(db, row.key) }));
}

function table(db: Database, query: TableQuery): Row[] {
	if (query.by !== "sets") return grouped(db, query, query.by);
	return query.sets.map(({ key, scope }) => {
		const now = series(db, scope, query.current, query.minimum);
		const before = series(db, scope, query.before, query.minimum);
		return { key, totals: now.totals, before: before.totals, active_days: now.worked, qualified: now.only === undefined || now.only.length > 0 };
	});
}

export type ReportResult<Q extends ReportQuery> = Q extends DetailQuery ? Detail : Row[];

export function runReport<Q extends ReportQuery>(db: Database, query: Q): ReportResult<Q> {
	// The two kinds of query and their answers, which the compiler cannot tie through `Q`.
	return (query.kind === "detail" ? detail(db, query) : table(db, query)) as ReportResult<Q>;
}
