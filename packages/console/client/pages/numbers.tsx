// The numbers of one person, team, project or the relay, as every page shows them.
import { ApiError, hrefOf, type MetricsReport, type MetricsNumbers, type MetricsRow, type MetricsTable } from "@omp-mesh/api";
import { ArrowDown, ArrowUp, Download, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Chart } from "../kit/Chart";
import { Segmented } from "../kit/Segmented";
import { Banner, Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { useLoad } from "../app/query";
import { amount, axisAmount, change, cost, GROUPS, type Measure, MEASURE_KEYS, MEASURES, nothing, STUCK, tokensOf, type Unit, value } from "../app/measures";
import { api } from "../app/store";
import { Figures, Read, Section } from "../app/ui";

export type Scope = { kind: "relay" } | { kind: "me" } | { kind: "person" | "team" | "project"; id: string };
export type Days = 7 | 30 | 90;

const PERIODS = [
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
] as const;

export function Period({ days, onChange }: { days: Days; onChange: (days: Days) => void }) {
	return <Segmented label="Period" options={PERIODS} value={String(days) as "7" | "30" | "90"} onChange={next => onChange(Number(next) as Days)} />;
}

function reportOf(scope: Scope, days: Days): Promise<MetricsReport> {
	switch (scope.kind) {
		case "relay":
			return api("metrics.relay", { days });
		case "me":
			return api("me.metrics", { days });
		case "person":
			return api("people.metrics", { person: scope.id, days });
		case "team":
			return api("teams.metrics", { team: scope.id, days });
		case "project":
			return api("projects.metrics", { project: scope.id, days });
	}
}

/** Where the same report is as CSV: the same days as on screen, so that the two agree. */
function csvOf(scope: Scope, report: MetricsReport, group_by: "day" | "model" | "tool" | "agent" | "project"): string {
	const input = { from: report.from, to: report.to, format: "csv", group_by } as const;
	switch (scope.kind) {
		case "relay":
			return hrefOf("metrics.relay", input);
		case "me":
			return hrefOf("me.metrics", input);
		case "person":
			return hrefOf("people.metrics", { person: scope.id, ...input });
		case "team":
			return hrefOf("teams.metrics", { team: scope.id, ...input });
		case "project":
			return hrefOf("projects.metrics", { project: scope.id, ...input });
	}
}

/** `null` when the relay will not show the sum because it is of too few people. */
export function useReport(scope: Scope, days: Days) {
	return useLoad(
		`numbers:${scope.kind}:${"id" in scope ? scope.id : ""}:${days}`,
		() =>
			reportOf(scope, days).catch((error: unknown) => {
				if (error instanceof ApiError && error.code === "too_few_people") return null;
				throw error;
			}),
		60_000,
	);
}

export function Withheld() {
	return (
		<Empty title="Too few people to show a sum">
			With only sums of groups collected, a sum of fewer than five people would give away one person’s numbers, so the relay shows none.
		</Empty>
	);
}

export function Csv({ href, what }: { href: string; what: string }) {
	return (
		<a className="btn btn-small" href={href} download>
			<Download size={14} aria-hidden />
			Export CSV<span className="sr-only"> of {what}</span>
		</a>
	);
}

const CALENDAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const CALENDAR_LONG = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** A day of the relay's calendar, `YYYY-MM-DD`, in words. */
const calendar = (date: string, long = false) => (long ? CALENDAR_LONG : CALENDAR).format(Date.parse(`${date}T00:00:00Z`));

/** Every day from `from` to `to`. */
function datesBetween(from: string, to: string): string[] {
	const dates: string[] = [];
	for (let at = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); at <= end; at += 86_400_000) dates.push(new Date(at).toISOString().slice(0, 10));
	return dates;
}

export function RangeNote({ range }: { range: Pick<MetricsTable, "from" | "to" | "previous" | "time_zone"> }) {
	return (
		<p className="section-note">
			{calendar(range.from)} to {calendar(range.to)}, compared with {calendar(range.previous.from)} to {calendar(range.previous.to)}. Days are in {range.time_zone}.
		</p>
	);
}

/** How a number moved. An arrow and a sign, never a color: more is not better. */
export function Delta({ now, before, unit = "count" }: { now: number; before: number; unit?: Unit }) {
	const moved = change(now, before);
	const Icon = moved.direction === "up" ? ArrowUp : moved.direction === "down" ? ArrowDown : undefined;
	return (
		<span className="delta" title={`Before: ${amount(before, unit)}`}>
			{Icon && <Icon size={11} aria-hidden />}
			{moved.text}
		</span>
	);
}

function Figure({ main, children }: { main: ReactNode; children?: ReactNode }) {
	return (
		<>
			{main}
			{children && <span className="figure-sub">{children}</span>}
		</>
	);
}

function CostDelta({ totals, before }: { totals: MetricsNumbers; before: MetricsNumbers }) {
	if (cost(totals) === "Unknown" || cost(before) === "Unknown") return null;
	return <Delta now={totals.cost_microusd} before={before.cost_microusd} unit="money" />;
}

interface ModelRow {
	model: string;
	calls: number;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	cost_microusd: number;
	unpriced_calls: number;
	/** The part of the estimate that came from runs a message started. */
	from_messages: number;
}

/** One row per model: the report splits each by whether a message started the run. */
function byModel(report: MetricsReport): ModelRow[] {
	const rows = new Map<string, ModelRow>();
	for (const { model, caused, ...n } of report.models) {
		const row = rows.get(model) ?? { model, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_microusd: 0, unpriced_calls: 0, from_messages: 0 };
		for (const key of ["calls", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_microusd", "unpriced_calls"] as const) row[key] += n[key];
		if (caused) row.from_messages += n.cost_microusd;
		rows.set(model, row);
	}
	return [...rows.values()].toSorted((a, b) => b.cost_microusd - a.cost_microusd || b.calls - a.calls);
}

const modelName = (model: string) => (model === "other" ? "Other models" : model);

/** The answers somebody looks for first: what it costs, on what, how much was done, and who did it. */
export function KeyFigures({ report, people }: { report: MetricsReport; people?: { active: number; before: number } }) {
	const { totals, before } = report;
	const top = byModel(report)[0];
	return (
		<Figures
			items={[
				{
					label: "Estimated cost",
					value: (
						<Figure main={cost(totals)}>
							<CostDelta totals={totals} before={before} />
							{totals.unpriced_calls > 0 && (
								<span>
									{amount(totals.unpriced_calls, "count")} {totals.unpriced_calls === 1 ? "call" : "calls"} without a price
								</span>
							)}
						</Figure>
					),
				},
				...(people
					? [
							{
								label: "People active",
								value: (
									<Figure main={people.active}>
										<Delta now={people.active} before={people.before} />
									</Figure>
								),
							},
						]
					: [
							{
								label: "Days with activity",
								value: (
									<Figure main={report.active_days}>
										<span>of {datesBetween(report.from, report.to).length}</span>
									</Figure>
								),
							},
						]),
				{
					label: "Most expensive model",
					value: top ? (
						<Figure main={<span className="figure-name">{modelName(top.model)}</span>}>
							<span>
								{cost(top)}
								{report.models.length > 0 && byModel(report).length > 1 ? `, of ${byModel(report).length} models` : ""}
							</span>
						</Figure>
					) : (
						<span className="muted">None</span>
					),
				},
				{
					label: "Prompts received",
					value: (
						<Figure main={amount(totals.prompts, "count")}>
							<Delta now={totals.prompts} before={before.prompts} />
						</Figure>
					),
				},
				{
					label: "Runs",
					value: (
						<Figure main={amount(totals.runs, "count")}>
							<Delta now={totals.runs} before={before.runs} />
						</Figure>
					),
				},
				{
					label: "Tokens",
					value: (
						<Figure main={amount(tokensOf(totals), "tokens")}>
							<Delta now={tokensOf(totals)} before={tokensOf(before)} unit="tokens" />
						</Figure>
					),
				},
			]}
		/>
	);
}

/** Where something waited or was turned down. */
export function Stuck({ totals, before }: { totals: MetricsNumbers; before: MetricsNumbers }) {
	const some = STUCK.filter(key => totals[key] > 0);
	if (some.length === 0) return <p className="section-note">Nothing was held, refused, expired, stopped by a limit or blocked.</p>;
	return (
		<ul className="stuck" aria-label="Where something was stuck">
			{some.map(key => (
				<li key={key}>
					<TriangleAlert size={14} aria-hidden />
					<span>
						{MEASURES[key].label}: <strong>{amount(totals[key], "count")}</strong>
					</span>
					<Delta now={totals[key]} before={before[key]} />
				</li>
			))}
		</ul>
	);
}

const CHARTED = ["cost_microusd", "tokens", "prompts", "runs", "run_s", "tool_calls", "sent", "received"] as const;
type Charted = (typeof CHARTED)[number];

export function DailyChart({ report }: { report: MetricsReport }) {
	const [picked, setPicked] = useState<Charted>("cost_microusd");
	const label = picked === "tokens" ? "Tokens" : MEASURES[picked].label;
	const unit: Unit = picked === "tokens" ? "tokens" : MEASURES[picked].unit;
	const found = new Map(report.days.map(each => [each.date, each]));
	const dates = datesBetween(report.from, report.to);
	const values = dates.map(date => {
		const each = found.get(date);
		if (!each) return null;
		if (picked === "tokens") return tokensOf(each);
		if (picked === "cost_microusd" && each.cost_microusd === 0 && each.unpriced_calls > 0) return null;
		return each[picked];
	});
	return (
		<div className="daily">
			<label className="daily-pick">
				<span>Show per day</span>
				<select className="input" value={picked} onChange={event => setPicked(event.target.value as Charted)}>
					{CHARTED.map(key => (
						<option key={key} value={key}>
							{key === "tokens" ? "Tokens" : MEASURES[key].label}
						</option>
					))}
				</select>
			</label>
			<Chart
				label={label}
				ticks={dates.map(date => calendar(date))}
				titles={dates.map(date => calendar(date, true))}
				values={values}
				format={n => amount(n, unit)}
				formatAxis={n => axisAmount(n, unit)}
				missing={picked === "cost_microusd" ? "Unknown" : "Not recorded"}
			/>
		</div>
	);
}

function Share({ part, of }: { part: number; of: number }) {
	return (
		<span className="share" aria-hidden="true">
			<span style={{ width: `${of > 0 ? (part / of) * 100 : 0}%` }} />
		</span>
	);
}

export function Models({ scope, report }: { scope: Scope; report: MetricsReport }) {
	const rows = byModel(report);
	const highest = rows[0]?.cost_microusd ?? 0;
	const tokens = (key: "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens", header: string): Column<ModelRow> => ({
		key,
		header,
		end: true,
		cell: row => amount(row[key], "tokens"),
		sort: row => row[key],
	});
	const columns: Column<ModelRow>[] = [
		{ key: "model", header: "Model", cell: row => <span className="mono">{modelName(row.model)}</span>, sort: row => row.model },
		{
			key: "cost",
			header: "Estimated cost",
			end: true,
			cell: row => (
				<>
					{cost(row)}
					<Share part={row.cost_microusd} of={highest} />
				</>
			),
			sort: row => (cost(row) === "Unknown" ? -1 : row.cost_microusd),
		},
		{ key: "from_messages", header: "From messages", end: true, cell: row => (cost(row) === "Unknown" ? "Unknown" : amount(row.from_messages, "money")), sort: row => row.from_messages },
		{ key: "calls", header: "Calls", end: true, cell: row => amount(row.calls, "count"), sort: row => row.calls },
		{ key: "unpriced", header: "Without a price", end: true, cell: row => amount(row.unpriced_calls, "count"), sort: row => row.unpriced_calls },
		tokens("input_tokens", "Input"),
		tokens("output_tokens", "Output"),
		tokens("cache_read_tokens", "Cache read"),
		tokens("cache_write_tokens", "Cache write"),
	];
	return (
		<Section
			title="Models"
			count={rows.length}
			actions={rows.length > 0 && <Csv href={csvOf(scope, report, "model")} what="models" />}
			note="Tokens and estimated cost at list price, of the calls omp reports; not the invoice. “From messages” is the cost of runs that a message started."
		>
			{rows.length === 0 ? <Empty title="No model call was counted" /> : <Table figures label="Models" columns={columns} rows={rows} rowKey={row => row.model} initialSort="cost" initialDown />}
		</Section>
	);
}

const TOOL_WORDS: Record<string, string> = {
	read: "Reading files",
	search: "Searching",
	edit: "Editing",
	shell: "Shell",
	eval: "Eval",
	task: "Starting subagents",
	web: "Web search",
	code: "Language server, debugger, scans",
	forge: "GitHub and GitLab",
	session: "Session keeping",
	memory: "Memory and skills",
	mcp: "MCP servers",
	other: "Other",
};

const AGENT_WORDS: Record<string, string> = { task: "task", sonic: "sonic", scout: "scout", reviewer: "reviewer", "security-reviewer": "security-reviewer", other: "Other agents" };

function Kinds({ title, items, words, csv, note }: { title: string; items: MetricsReport["tools"]; words: Record<string, string>; csv: string; note: string }) {
	const highest = Math.max(0, ...items.map(item => item.n));
	const columns: Column<MetricsReport["tools"][number]>[] = [
		{ key: "kind", header: "Kind", cell: item => words[item.kind] ?? item.kind, sort: item => words[item.kind] ?? item.kind },
		{
			key: "n",
			header: "Times",
			end: true,
			cell: item => (
				<>
					{amount(item.n, "count")}
					<Share part={item.n} of={highest} />
				</>
			),
			sort: item => item.n,
		},
	];
	return (
		<Section title={title} actions={items.length > 0 && <Csv href={csv} what={title.toLowerCase()} />} note={note}>
			{items.length === 0 ? <Empty title="None counted" /> : <Table label={title} columns={columns} rows={items} rowKey={item => item.kind} initialSort="n" initialDown />}
		</Section>
	);
}

function span(seconds: number): string {
	if (seconds < 3600) return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)} h`;
	const days = Math.round(seconds / 86_400);
	return days === 1 ? "1 day" : `${days} days`;
}

interface Step {
	label: string;
	auto: number;
	other: number;
}

function Replies({ report }: { report: MetricsReport }) {
	// Steps nobody needed at either end are left out; those between stay, so that the shape is kept.
	const first = report.replies.findIndex(step => step.auto + step.other > 0);
	const last = report.replies.findLastIndex(step => step.auto + step.other > 0);
	const steps: Step[] = report.replies.map((step, i) => {
		const from = report.replies[i - 1]?.upto_s;
		return {
			label: step.upto_s === undefined ? `Longer than ${span(from ?? 0)}` : from === undefined ? `Up to ${span(step.upto_s)}` : `${span(from)} to ${span(step.upto_s)}`,
			auto: step.auto,
			other: step.other,
		};
	});
	const highest = Math.max(...steps.map(step => step.auto + step.other));
	const columns: Column<Step>[] = [
		{ key: "label", header: "Reply after", cell: step => step.label },
		{ key: "other", header: "After somebody typed", end: true, cell: step => amount(step.other, "count") },
		{ key: "auto", header: "Automatic", end: true, cell: step => amount(step.auto, "count") },
		{
			key: "all",
			header: "Both",
			end: true,
			cell: step => (
				<>
					{amount(step.auto + step.other, "count")}
					<Share part={step.auto + step.other} of={highest} />
				</>
			),
		},
	];
	return (
		<>
			<dl className="facts">
				<dt>Half the replies came within</dt>
				<dd>{report.reply_median_s === undefined ? <span className="muted">No reply yet</span> : `about ${span(report.reply_median_s)}`}</dd>
				<dt>Half the automatic ones within</dt>
				<dd>{report.auto_reply_median_s === undefined ? <span className="muted">No reply yet</span> : `about ${span(report.auto_reply_median_s)}`}</dd>
			</dl>
			<Table figures label="Time to a reply" columns={columns} rows={steps.slice(first, last + 1)} rowKey={step => step.label} />
		</>
	);
}

const PROJECT_COLUMNS: Column<MetricsReport["projects"][number]>[] = [
	// The project's page, which its members may see too.
	{ key: "name", header: "Project", cell: row => (row.id ? <a href={`#/projects/${row.id}`}>{row.name}</a> : row.name), sort: row => row.name },
	{ key: "cost", header: "Estimated cost", end: true, cell: cost, sort: row => row.cost_microusd },
	{ key: "tokens", header: "Tokens", end: true, cell: row => amount(tokensOf(row), "tokens"), sort: tokensOf },
	{ key: "prompts", header: "Prompts", end: true, cell: row => amount(row.prompts, "count"), sort: row => row.prompts },
	{ key: "runs", header: "Runs", end: true, cell: row => amount(row.runs, "count"), sort: row => row.runs },
	{ key: "run_s", header: "Run open", end: true, cell: row => amount(row.run_s, "time"), sort: row => row.run_s },
];

/** Every number there is, this period and the one before, with what each is. */
function AllNumbers({ scope, report }: { scope: Scope; report: MetricsReport }) {
	const { totals, before } = report;
	return (
		<Section title="Every number" actions={<Csv href={csvOf(scope, report, "day")} what="every number per day" />}>
			<table className="table table-figures all-numbers" aria-label="Every number">
				<thead>
					<tr>
						<th scope="col">Number</th>
						<th scope="col" data-end>
							This period
						</th>
						<th scope="col" data-end>
							Before
						</th>
						<th scope="col" data-end>
							Change
						</th>
					</tr>
				</thead>
				{GROUPS.map(group => (
					<tbody key={group}>
						<tr className="group-row">
							<th scope="rowgroup" colSpan={4}>
								{group}
							</th>
						</tr>
						{MEASURE_KEYS.filter(key => MEASURES[key].group === group).map((key: Measure) => (
							<tr key={key}>
								<td>
									{MEASURES[key].label}
									{MEASURES[key].about && <span className="cell-sub">{MEASURES[key].about}</span>}
								</td>
								<td data-end data-label="This period">
									{value(totals, key)}
								</td>
								<td data-end data-label="Before">
									{value(before, key)}
								</td>
								<td data-end data-label="Change">
									{key === "cost_microusd" ? <CostDelta totals={totals} before={before} /> : <Delta now={totals[key]} before={before[key]} unit={MEASURES[key].unit} />}
								</td>
							</tr>
						))}
					</tbody>
				))}
			</table>
		</Section>
	);
}

type DayRow = MetricsReport["days"][number];

/** One person's days, with when they started and stopped. */
function Days({ report }: { report: MetricsReport }) {
	const [open, setOpen] = useState(false);
	const rows = report.days.filter(each => !nothing(each) || each.first_at !== undefined);
	const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: report.time_zone });
	const time = (at: number | undefined) => (at === undefined ? <span className="muted">–</span> : clock.format(at));
	const columns: Column<DayRow>[] = [
		{ key: "date", header: "Day", cell: row => calendar(row.date, true), sort: row => row.date },
		{ key: "first", header: "First activity", end: true, cell: row => time(row.first_at) },
		{ key: "last", header: "Last activity", end: true, cell: row => time(row.last_at) },
		{ key: "open", header: "Conversation open", end: true, cell: row => amount(row.open_s, "time"), sort: row => row.open_s },
		{ key: "prompts", header: "Prompts", end: true, cell: row => amount(row.prompts, "count"), sort: row => row.prompts },
		{ key: "runs", header: "Runs", end: true, cell: row => amount(row.runs, "count"), sort: row => row.runs },
		{ key: "cost", header: "Estimated cost", end: true, cell: cost, sort: row => row.cost_microusd },
	];
	return (
		<Section
			title="Day by day"
			count={rows.length}
			actions={
				rows.length > 0 && (
					<button type="button" className="btn btn-small" aria-expanded={open} onClick={() => setOpen(!open)}>
						{open ? "Hide the days" : "Show the days"}
					</button>
				)
			}
			note={`First and last typing or work, in ${report.time_zone}. Days with nothing recorded are left out.`}
		>
			{rows.length === 0 ? <Empty title="No day with anything recorded" /> : open && <Table figures label="Day by day" columns={columns} rows={rows} rowKey={row => row.date} initialSort="date" initialDown />}
		</Section>
	);
}

/** `linked`: whoever reads this may open the other person's numbers. */
function Exchanged({ report, linked }: { report: MetricsReport; linked: boolean }) {
	if (report.exchanged.length === 0) return null;
	const who = report.of.name;
	const columns: Column<MetricsReport["exchanged"][number]>[] = [
		{ key: "name", header: "With", cell: row => (linked && row.id ? <a href={`#/metrics?of=person:${row.id}`}>{row.name}</a> : row.name), sort: row => row.name },
		{ key: "to", header: `From ${who} to them`, end: true, cell: row => amount(row.to_them, "count"), sort: row => row.to_them },
		{ key: "from", header: `From them to ${who}`, end: true, cell: row => amount(row.from_them, "count"), sort: row => row.from_them },
	];
	return (
		<Section title="With whom" note="Messages delivered to a conversation, as counts. What they said is not recorded here.">
			<Table figures label="With whom" columns={columns} rows={report.exchanged} rowKey={row => row.id ?? row.name} initialSort="to" initialDown />
		</Section>
	);
}

function MachinesUsed({ report }: { report: MetricsReport }) {
	if (report.machines.length === 0) return null;
	const unknown = <span className="muted">Unknown</span>;
	const columns: Column<MetricsReport["machines"][number]>[] = [
		{ key: "name", header: "Machine", cell: row => row.name, sort: row => row.name },
		{ key: "omp", header: "omp", cell: row => row.omp ?? unknown },
		{ key: "plugin", header: "Plugin", cell: row => row.plugin ?? unknown },
		{ key: "system", header: "System", cell: row => row.system ?? unknown },
		{ key: "last", header: "Last used", cell: row => calendar(row.last_day), sort: row => row.last_day },
	];
	return (
		<Section title="Machines used" count={report.machines.length}>
			<Table label="Machines used" columns={columns} rows={report.machines} rowKey={row => row.id} />
		</Section>
	);
}

/** Whether there is nothing to show but the reason why not. */
function absent(report: MetricsReport): boolean {
	if (report.of.kind === "person" && report.collecting === "groups") return true;
	return nothing(report.totals) && report.active_days === 0 && nothing(report.before);
}

/** Why there are no numbers: not collected, or nothing counted. Neither looks like a zero. */
function Absent({ report, you }: { report: MetricsReport; you: boolean }) {
	if (report.of.kind !== "person") return <Empty title="Nothing recorded in these days or the ones before">Numbers arrive while conversations are connected to this relay, from plugins that send them.</Empty>;
	if (report.collecting === "groups") {
		return (
			<Empty title="Numbers per person are not collected">
				This relay counts only sums of groups. What had been recorded per person was folded into those sums and cannot be told apart again.
			</Empty>
		);
	}
	return (
		<Empty title="Nothing recorded in these days or the ones before">
			That is not the same as no work: a number is recorded only while a conversation of {you ? "yours" : `${report.of.name}’s`} is connected to this relay, with a plugin that sends numbers and has shown its notice.
		</Empty>
	);
}

/** The whole report. `people` is the number of active people where more than one is summed. */
export function FullReport({ scope, report, people, children }: { scope: Scope; report: MetricsReport; people?: { active: number; before: number }; children?: ReactNode }) {
	const you = scope.kind === "me";
	if (absent(report)) return <Absent report={report} you={you} />;
	const person = report.of.kind === "person";
	return (
		<>
			{report.collecting === "groups" && <Banner tone="note">This relay counts only sums of groups; nothing is recorded per person.</Banner>}
			<div className="summary">
				<RangeNote range={report} />
				<KeyFigures report={report} people={people} />
				<Stuck totals={report.totals} before={report.before} />
			</div>
			<DailyChart report={report} />
			<Models scope={scope} report={report} />
			{children}
			{report.of.kind !== "project" && report.of.kind !== "relay" && report.projects.length > 0 && (
				<Section title="By project" actions={<Csv href={csvOf(scope, report, "project")} what="projects" />} note="A conversation on several projects counts in each, so these do not add up to the total.">
					<Table figures label="By project" columns={PROJECT_COLUMNS} rows={report.projects} rowKey={row => row.id ?? row.name} initialSort="cost" initialDown />
				</Section>
			)}
			<div className="two">
				<Kinds title="Tool calls" items={report.tools} words={TOOL_WORDS} csv={csvOf(scope, report, "tool")} note="By a fixed list of kinds; tool names are not recorded." />
				<Kinds title="Subagents" items={report.agents} words={AGENT_WORDS} csv={csvOf(scope, report, "agent")} note="Only omp’s own agents are named." />
			</div>
			{report.replies.some(step => step.auto + step.other > 0) && (
				<Section title="Time to a reply" note="In coarse steps, so the middle values are approximate. Automatic: nobody typed between the message arriving and the reply.">
					<Replies report={report} />
				</Section>
			)}
			<Exchanged report={report} linked={!you} />
			{person && <Days report={report} />}
			{person && <MachinesUsed report={report} />}
			<AllNumbers scope={scope} report={report} />
		</>
	);
}

/** The short form on a person's, team's or project's page. */
export function NumbersSection({ scope, people, extra }: { scope: { kind: "person" | "team" | "project"; id: string }; people?: (days: Days) => Promise<{ active: number; before: number } | undefined>; extra?: ReactNode }) {
	const [days, setDays] = useState<Days>(30);
	const report = useReport(scope, days);
	const active = useLoad(`active:${scope.kind}:${scope.id}:${days}`, async () => (await people?.(days)) ?? null, 60_000);
	return (
		<Section
			title="Numbers"
			actions={
				<>
					<Period days={days} onChange={setDays} />
					<a href={`#/metrics?of=${scope.kind}:${scope.id}&days=${days}`}>All numbers and export</a>
				</>
			}
		>
			<Read from={report} rows={3}>
				{data =>
					data === null ? (
						<Withheld />
					) : absent(data) ? (
						<Absent report={data} you={false} />
					) : (
						<div className="report">
							<div className="summary">
								<RangeNote range={data} />
								<KeyFigures report={data} people={active.data ?? undefined} />
								<Stuck totals={data.totals} before={data.before} />
							</div>
							<DailyChart report={data} />
						</div>
					)
				}
			</Read>
			{report.data?.collecting === "people" && extra}
		</Section>
	);
}

/** How many of these rows did anything, now and before. */
export function activeAmong(rows: readonly MetricsRow[]): { active: number; before: number } {
	return { active: rows.filter(row => row.active_days > 0).length, before: rows.filter(row => !nothing(row.before)).length };
}
