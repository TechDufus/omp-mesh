/**
 * The numbers: who may see whose, over which days, and what a sum of too few would give away. One person's report is
 * made one way, whoever asks, so that they and an admin see the same.
 */
import { ApiError, MAX_REPORT_DAYS, type MetricsReport, type MetricsRow, type MetricsTable, type Ref } from "@omp-mesh/api";
import { dateOf, dayOfDate, monthStart } from "../store/days";
import { anyMember, isOnProject, type MemberRow, projectById } from "../store/directory";
import { type Detail, type Periods, type Row, type Scope, zero } from "../store/reports";
import { type Ctx, found, type Handlers, record, seesAll, signedIn } from "./context";

/** Whoever is no admin sees sums only of this many people or more: of fewer, the rest is a colleague. */
const MINIMUM = 5;
const DEFAULT_DAYS = 7;

interface Asked {
	from?: string;
	to?: string;
	days?: number;
}

function periods(ctx: Ctx, asked: Asked): Periods {
	const { meter } = ctx.hub;
	const today = meter.day();
	const day = (date: string): number => {
		const found = dayOfDate(date);
		if (found === undefined) throw new ApiError("bad_request", `${date} is not a date`);
		return found;
	};
	const to = asked.to === undefined ? today : day(asked.to);
	let from = asked.from === undefined ? to - (asked.days ?? DEFAULT_DAYS) + 1 : day(asked.from);
	const length = to - from + 1;
	if (length < 1 || length > MAX_REPORT_DAYS) throw new ApiError("bad_request", `a report covers 1 to ${MAX_REPORT_DAYS} days`);
	const firstDay = meter.firstDay(today);
	// A month cannot be split, so a range that reaches into months starts with a whole one.
	const whole = (start: number) => (start < firstDay ? monthStart(start) : start);
	from = whole(from);
	return { current: { from, to }, before: { from: whole(from - length), to: from - 1 }, firstDay };
}

/** What every answer about a range says of it. */
const header = (ctx: Ctx, { current, before }: Periods) => ({
	from: dateOf(current.from),
	to: dateOf(current.to),
	previous: { from: dateOf(before.from), to: dateOf(before.to) },
	time_zone: ctx.hub.meter.zone,
	collecting: ctx.hub.meter.mode,
});

/**
 * Whether a sum over a group of `size` may be shown, and on how many people each day of it must rest. With only groups
 * recorded it is nobody's numbers that are kept, and a small group's sum would be its people's, for an admin too.
 */
function guard(ctx: Ctx, size: number): number {
	const everything = seesAll(ctx.caller);
	const recorded = ctx.hub.meter.mode;
	if (everything && recorded === "people") return 0;
	if (size < MINIMUM) throw new ApiError("too_few_people", `numbers of fewer than ${MINIMUM} people are not shown as a sum`);
	// Which of them worked is known only where numbers are kept per person.
	return everything || recorded === "groups" ? 0 : MINIMUM;
}

/** What someone or something is called in the numbers, once what waits has been written and so has its id. */
function metricId(ctx: Ctx, kind: "person" | "team" | "project", ref: string): number | undefined {
	ctx.hub.meter.flush();
	return ctx.db.query<{ id: number }, [string, string]>("SELECT id FROM metric_ids WHERE kind = ? AND ref = ?").get(kind, ref)?.id;
}

/** A team's people as the reports know them, and the rows kept for the team itself. */
function teamScope(ctx: Ctx, team: string): Scope {
	const who = ctx.db
		.query<{ id: number }, [string]>("SELECT i.id FROM team_members m JOIN metric_ids i ON i.kind = 'person' AND i.ref = m.member_id WHERE m.team_id = ?")
		.all(team)
		.map(row => row.id);
	const own = metricId(ctx, "team", team);
	if (own !== undefined) who.push(-own);
	return { who };
}

const count = (ctx: Ctx, sql: string, ...params: string[]): number => ctx.db.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0;
const teamSize = (ctx: Ctx, team: string): number =>
	count(ctx, "SELECT count(*) AS n FROM team_members t JOIN members m ON m.id = t.member_id WHERE t.team_id = ? AND m.removed_at IS NULL", team);
const projectSize = (ctx: Ctx, project: string): number => count(ctx, "SELECT count(*) AS n FROM access WHERE project_id = ?", project);

/**
 * A project breakdown as the caller may know it. Of their own numbers, a project they are not on any more is unnamed;
 * of others', it is left out, so that nobody learns of a hidden project from a sum.
 */
function namedProjects(ctx: Ctx, projects: Detail["projects"], own: boolean): MetricsReport["projects"] {
	const everything = seesAll(ctx.caller);
	const caller = ctx.caller.kind === "person" ? ctx.caller.member.id : "";
	return projects.flatMap(({ ref, name, ...numbers }) => {
		if (!everything && !(ref !== undefined && isOnProject(ctx.db, caller, ref))) {
			return own ? [{ name: "a former project", ...numbers }] : [];
		}
		return [{ id: ref, name: name || "a former project", ...numbers }];
	});
}

async function report(
	ctx: Ctx,
	asked: Asked,
	of: MetricsReport["of"],
	{ scope, minimum, person, byProject = true, own = false }: { scope: Scope; minimum: number; person?: number; byProject?: boolean; own?: boolean },
): Promise<MetricsReport> {
	const range = periods(ctx, asked);
	const head = header(ctx, range);
	ctx.hub.meter.flush();
	const { qualified, projects, exchanged, ...detail } = await ctx.hub.reports.run({ kind: "detail", ...range, scope, minimum, person, byProject });
	if (!qualified) throw new ApiError("too_few_people", `on no day of this range were ${MINIMUM} people at work, so there is nothing to show as a sum`);
	return {
		of,
		...head,
		...detail,
		projects: namedProjects(ctx, projects, own),
		exchanged: exchanged.map(({ ref, ...other }) => ({ id: ref, ...other })),
	};
}

/** One person's, the same for them and for an admin. With only groups recorded there is nothing under their name. */
function personReport(ctx: Ctx, asked: Asked, member: MemberRow): Promise<MetricsReport> {
	// With only groups, what may still wait to go into the sums is no longer anyone's to see.
	const id = ctx.hub.meter.mode === "groups" ? -1 : (metricId(ctx, "person", member.id) ?? -1);
	const own = ctx.caller.kind === "person" && ctx.caller.member.id === member.id;
	return report(ctx, asked, { kind: "person", id: member.id, name: member.name }, { scope: { who: id < 0 ? [] : [id] }, minimum: 0, person: id, own });
}

const rowOf = (row: Row | undefined, id: string | undefined, name: string): MetricsRow => ({
	id,
	name,
	totals: row?.totals ?? zero(),
	before: row?.before ?? zero(),
	active_days: row?.active_days ?? 0,
	last_at: row?.last_at,
});

/** Rows for the sets, such as each team's people, in one go of the worker. */
async function setRows(ctx: Ctx, range: Periods, sets: { id: string; name: string; scope: Scope }[], minimum: number): Promise<MetricsRow[]> {
	if (sets.length === 0) return [];
	const rows = await ctx.hub.reports.run({ kind: "table", by: "sets", ...range, minimum, sets: sets.map((set, key) => ({ key, scope: set.scope })) });
	return rows.flatMap(row => (row.qualified ? [rowOf(row, sets[row.key].id, sets[row.key].name)] : []));
}

export const metrics: Handlers<
	| "me.metrics"
	| "people.metrics"
	| "people.deleteMetrics"
	| "teams.metrics"
	| "projects.metrics"
	| "metrics.people"
	| "metrics.teams"
	| "metrics.projects"
	| "metrics.relay"
> = {
	"me.metrics": (ctx, asked) => personReport(ctx, asked, signedIn(ctx).member),

	"people.metrics": (ctx, { person, ...asked }) => personReport(ctx, asked, found(anyMember(ctx.db, person), "person")),

	"people.deleteMetrics": (ctx, { person }) => {
		const member = found(anyMember(ctx.db, person), "person");
		ctx.hub.eraseNumbers(person, () => record(ctx, member.name, person));
		ctx.hub.log(`deleted the numbers recorded about ${member.name}`);
		return {};
	},

	"teams.metrics": (ctx, { team, ...asked }) => {
		const row = found(ctx.db.query<Ref, [string]>("SELECT id, name FROM teams WHERE id = ?").get(team) ?? undefined, "team");
		if (!seesAll(ctx.caller) && ctx.db.query("SELECT 1 FROM team_members WHERE team_id = ? AND member_id = ?").get(team, signedIn(ctx).member.id) === null) {
			throw new ApiError("not_found", "there is no such team");
		}
		const minimum = guard(ctx, teamSize(ctx, team));
		return report(ctx, asked, { kind: "team", id: team, name: row.name }, { scope: teamScope(ctx, team), minimum });
	},

	"projects.metrics": (ctx, { project, ...asked }) => {
		const row = found(projectById(ctx.db, project), "project");
		if (!seesAll(ctx.caller) && !isOnProject(ctx.db, signedIn(ctx).member.id, project)) throw new ApiError("not_found", "there is no such project");
		const minimum = guard(ctx, projectSize(ctx, project));
		const scope = { project: metricId(ctx, "project", project) ?? -1 };
		return report(ctx, asked, { kind: "project", id: project, name: row.name }, { scope, minimum, byProject: false });
	},

	"metrics.relay": (ctx, asked) => {
		const minimum = guard(ctx, count(ctx, "SELECT count(*) AS n FROM members WHERE removed_at IS NULL AND suspended_at IS NULL"));
		return report(ctx, asked, { kind: "relay", name: "everyone" }, { scope: {}, minimum });
	},

	"metrics.people": async (ctx, asked): Promise<MetricsTable> => {
		const range = periods(ctx, asked);
		const head = header(ctx, range);
		if (ctx.hub.meter.mode === "groups") return { ...head, rows: [] };
		ctx.hub.meter.flush();
		const rows = new Map((await ctx.hub.reports.run({ kind: "table", by: "who", ...range })).map(row => [row.ref, row]));
		const members = ctx.db.query<{ id: string; name: string; removed_at: number | null }, []>("SELECT id, name, removed_at FROM members ORDER BY name").all();
		return {
			...head,
			// Someone who left is listed while there is something recorded in the range.
			rows: members.filter(m => m.removed_at === null || rows.has(m.id)).map(m => rowOf(rows.get(m.id), m.id, m.name)),
		};
	},

	"metrics.teams": async (ctx, asked): Promise<MetricsTable> => {
		const range = periods(ctx, asked);
		const head = header(ctx, range);
		const everything = seesAll(ctx.caller);
		const groups = ctx.hub.meter.mode === "groups";
		const teams = everything
			? ctx.db.query<Ref, []>("SELECT id, name FROM teams ORDER BY name").all()
			: ctx.db.query<Ref, [string]>("SELECT t.id, t.name FROM teams t JOIN team_members m ON m.team_id = t.id WHERE m.member_id = ? ORDER BY t.name").all(signedIn(ctx).member.id);
		const shown = teams.filter(team => (everything && !groups) || teamSize(ctx, team.id) >= MINIMUM);
		// A team without people still has to be asked for after what waits is written.
		ctx.hub.meter.flush();
		const sets = shown.map(team => ({ ...team, scope: teamScope(ctx, team.id) }));
		return { ...head, rows: await setRows(ctx, range, sets, everything || groups ? 0 : MINIMUM) };
	},

	"metrics.projects": async (ctx, asked): Promise<MetricsTable> => {
		const range = periods(ctx, asked);
		const head = header(ctx, range);
		ctx.hub.meter.flush();
		const everything = seesAll(ctx.caller);
		const groups = ctx.hub.meter.mode === "groups";
		const projects = ctx.db.query<Ref, []>("SELECT id, name FROM projects ORDER BY name").all();
		if (!everything) {
			const me = signedIn(ctx).member.id;
			const sets = projects
				.filter(p => isOnProject(ctx.db, me, p.id) && projectSize(ctx, p.id) >= MINIMUM)
				.map(p => ({ ...p, scope: { project: metricId(ctx, "project", p.id) ?? -1 } }));
			return { ...head, rows: await setRows(ctx, range, sets, groups ? 0 : MINIMUM) };
		}
		const found = await ctx.hub.reports.run({ kind: "table", by: "project", ...range });
		const rows = new Map(found.map(row => [row.ref, row]));
		const listed = projects.filter(p => !groups || projectSize(ctx, p.id) >= MINIMUM).map(p => rowOf(rows.get(p.id), p.id, p.name));
		// A project that was deleted keeps its numbers; with only groups, how many were on it is not known any more.
		const gone = groups ? [] : found.filter(row => row.ref === undefined).map(row => rowOf(row, undefined, row.name || "a former project"));
		return { ...head, rows: [...listed, ...gone] };
	},
};
