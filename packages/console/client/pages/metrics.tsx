import { hrefOf, type MetricsRow, type MetricsTable } from "@omp-mesh/api";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { ago } from "../app/format";
import { useLoad } from "../app/query";
import { amount, cost, nothing, STUCK, tokensOf } from "../app/measures";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { PageHead, Read, Section } from "../app/ui";
import { activeAmong, Csv, type Days, Delta, FullReport, KeyFigures, Period, RangeNote, type Scope, Stuck, useReport, Withheld } from "./numbers";

const KINDS = {
	people: { title: "People", one: "Person", of: "person" },
	teams: { title: "Teams", one: "Team", of: "team" },
	projects: { title: "Projects", one: "Project", of: "project" },
} as const;

/** The page shows anything but "me", which is on My mesh. */
function parseScope(of: string): Exclude<Scope, { kind: "me" }> {
	const [kind, id] = of.split(":");
	return (kind === "person" || kind === "team" || kind === "project") && id ? { kind, id } : { kind: "relay" };
}

export function MetricsPage({ query }: { query: URLSearchParams }) {
	const of = query.get("of") ?? "relay";
	const scope = parseScope(of);
	const asked = Number(query.get("days"));
	const days: Days = asked === 7 || asked === 90 ? asked : 30;
	const go = (next: { of?: string; days?: Days }) => navigate(`#/metrics?of=${next.of ?? of}&days=${next.days ?? days}`);
	const report = useReport(scope, days);
	const lists = useLoad("metrics:lists", async () => {
		const [teams, projects, people] = await Promise.all([api("teams.list", {}), api("projects.list", {}), api("people.list", {})]);
		return { person: people.items, team: teams.items, project: projects.items };
	});
	// Of the people summed here: everyone for the relay, the members for a team.
	const teamId = scope.kind === "team" ? scope.id : "";
	const people = useLoad(
		`metrics:people:${scope.kind}:${teamId}:${days}`,
		async () => {
			if (scope.kind !== "relay" && scope.kind !== "team") return null;
			const [table, team] = await Promise.all([api("metrics.people", { days }), teamId ? api("teams.get", { team: teamId }) : null]);
			const members = team && new Set(team.members.map(member => member.id));
			return { ...table, rows: members ? table.rows.filter(row => row.id !== undefined && members.has(row.id)) : table.rows };
		},
		60_000,
	);
	const groups = useLoad(
		`metrics:groups:${scope.kind}:${days}`,
		async () => {
			if (scope.kind !== "relay") return null;
			const [teams, projects] = await Promise.all([api("metrics.teams", { days }), api("metrics.projects", { days })]);
			return { teams, projects };
		},
		60_000,
	);

	const active = people.data && people.data.collecting === "people" ? activeAmong(people.data.rows) : undefined;
	// The list of names is read apart from the report, which may be withheld.
	const name = "id" in scope ? lists.data?.[scope.kind].find(item => item.id === scope.id)?.name : undefined;

	return (
		<div className="page">
			<PageHead
				title={name === undefined ? "Metrics" : `Metrics for ${name}`}
				about="Counts from the mesh’s own conversations, never their text. More is not better."
				back={scope.kind === "relay" ? undefined : { href: `#/metrics?of=relay&days=${days}`, label: "Metrics for everyone" }}
				actions={<Period days={days} onChange={next => go({ days: next })} />}
			/>
			<div className="filters">
				<div className="field">
					<label htmlFor="metrics-of">Numbers for</label>
					<select id="metrics-of" className="input" value={of} onChange={event => go({ of: event.target.value })}>
						<option value="relay">Everyone</option>
						{(["team", "project", "person"] as const).map(kind => (
							<optgroup key={kind} label={kind === "team" ? "Teams" : kind === "project" ? "Projects" : "People"}>
								{lists.data?.[kind].map(item => (
									<option key={item.id} value={`${kind}:${item.id}`}>
										{item.name}
									</option>
								))}
							</optgroup>
						))}
					</select>
				</div>
				{"id" in scope && <a href={`#/${scope.kind === "person" ? "people" : `${scope.kind}s`}/${scope.id}`}>Open its page</a>}
			</div>
			<Read from={report} rows={6}>
				{data =>
					data === null ? (
						<Withheld />
					) : (
						<FullReport scope={scope} report={data} people={active}>
							{(scope.kind === "relay" || scope.kind === "team") && (
								<Read from={people}>
									{table => table && <Compare kind="people" table={table} days={days} team={scope.kind === "team" ? data.of.name : undefined} />}
								</Read>
							)}
							{scope.kind === "relay" && (
								<Read from={groups}>
									{found =>
										found && (
											<>
												<Compare kind="teams" table={found.teams} days={days} />
												<Compare kind="projects" table={found.projects} days={days} />
											</>
										)
									}
								</Read>
							)}
						</FullReport>
					)
				}
			</Read>
		</div>
	);
}

/** Whether nothing was counted for a row, which is shown as a dash and not as zeros. */
const idle = (row: MetricsRow) => row.active_days === 0 && nothing(row.totals);

const stuck = (row: MetricsRow) => STUCK.reduce((sum, key) => sum + row.totals[key], 0);

function Compare({ kind, table, days, team }: { kind: keyof typeof KINDS; table: MetricsTable; days: Days; team?: string }) {
	const words = KINDS[kind];
	const title = team === undefined ? words.title : `Members of ${team}`;
	const number = (key: string, header: string, read: (row: MetricsRow) => number, show: (row: MetricsRow) => string, before?: (row: MetricsRow) => number): Column<MetricsRow> => ({
		key,
		header,
		end: true,
		cell: row =>
			idle(row) ? (
				<span className="muted">
					<span aria-hidden>–</span>
					<span className="sr-only">nothing recorded</span>
				</span>
			) : (
				<>
					{show(row)}
					{before && (
						<span className="cell-sub">
							<Delta now={read(row)} before={before(row)} />
						</span>
					)}
				</>
			),
		sort: row => (idle(row) ? -1 : read(row)),
	});
	const columns: Column<MetricsRow>[] = [
		{ key: "name", header: words.one, cell: row => (row.id ? <a href={`#/metrics?of=${words.of}:${row.id}&days=${days}`}>{row.name}</a> : row.name), sort: row => row.name },
		number(
			"cost",
			"Estimated cost",
			row => row.totals.cost_microusd,
			row => cost(row.totals),
			row => row.before.cost_microusd,
		),
		number(
			"tokens",
			"Tokens",
			row => tokensOf(row.totals),
			row => amount(tokensOf(row.totals), "tokens"),
		),
		number(
			"prompts",
			"Prompts",
			row => row.totals.prompts,
			row => amount(row.totals.prompts, "count"),
			row => row.before.prompts,
		),
		number(
			"runs",
			"Runs",
			row => row.totals.runs,
			row => amount(row.totals.runs, "count"),
		),
		number(
			"run_s",
			"Run open",
			row => row.totals.run_s,
			row => amount(row.totals.run_s, "time"),
		),
		number(
			"days",
			"Active days",
			row => row.active_days,
			row => String(row.active_days),
		),
		number("stuck", "Stuck", stuck, row => amount(stuck(row), "count")),
		...(kind === "people"
			? [
					{
						key: "last",
						header: "Last activity",
						end: true,
						cell: (row: MetricsRow) => (row.last_at === undefined ? <span className="muted">Nothing recorded</span> : ago(row.last_at)),
						sort: (row: MetricsRow) => row.last_at ?? 0,
					},
				]
			: []),
	];
	const href = hrefOf(`metrics.${kind}`, { from: table.from, to: table.to, format: "csv" });
	const groups = table.collecting === "groups";
	const uncollected = groups && kind === "people";
	return (
		<Section
			title={title}
			count={uncollected ? undefined : table.rows.length}
			actions={table.rows.length > 0 && <Csv href={href} what={team === undefined ? words.title.toLowerCase() : "everyone, this team’s members among them"} />}
			note={
				uncollected
					? undefined
					: team !== undefined
						? "All of each member’s work, not only on this team’s projects. The export holds everyone."
						: kind === "projects"
							? "A conversation on several projects counts in each, so these do not add up to the total."
							: kind === "teams"
								? "Somebody on several teams counts in each, so these do not add up to the total."
								: "“Stuck” adds up what was held, refused, expired, stopped by a limit or blocked."
			}
		>
			{uncollected ? (
				<Empty title="Numbers per person are not collected">This relay counts only sums of groups. That is set under Settings.</Empty>
			) : table.rows.length === 0 ? (
				<Empty title={`No ${words.title.toLowerCase()} to compare`}>{groups && `With only sums collected, a ${words.one.toLowerCase()} is shown from five people on.`}</Empty>
			) : (
				<Table figures label={title} columns={columns} rows={table.rows} rowKey={row => row.id ?? row.name} initialSort="cost" initialDown />
			)}
		</Section>
	);
}

/** The week at a glance, on the Overview. */
export function Week() {
	const report = useReport({ kind: "relay" }, 7);
	const people = useLoad("metrics:week:people", () => api("metrics.people", { days: 7 }), 60_000);
	return (
		<Section title="The last 7 days" actions={<a href="#/metrics">All metrics</a>}>
			<Read from={report} rows={2}>
				{data =>
					data === null ? (
						<Withheld />
					) : nothing(data.totals) && nothing(data.before) ? (
						<Empty title="Nothing recorded yet">Numbers arrive while conversations are connected to this relay, from plugins that send them.</Empty>
					) : (
						<div className="summary">
							<RangeNote range={data} />
							<KeyFigures report={data} people={people.data?.collecting === "people" ? activeAmong(people.data.rows) : undefined} />
							<Stuck totals={data.totals} before={data.before} />
						</div>
					)
				}
			</Read>
		</Section>
	);
}
