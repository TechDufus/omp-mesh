import { type AuditEntry, PHASE_ONE_ACTIONS } from "@omp-mesh/api";
import { Download } from "lucide-react";
import { useState } from "react";
import { Empty, Failed, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { ACTIONS } from "../app/actions";
import { moment } from "../app/format";
import { usePaged } from "../app/paged";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api, explain, notify } from "../app/store";
import { Field, PageHead, Read, Section, Select } from "../app/ui";
import { choice, PersonLink } from "./parts";

/** Without what only rows from before the API are called. */
const FILTERS = Object.entries(ACTIONS)
	.filter(([action]) => !PHASE_ONE_ACTIONS.some(old => old === action))
	.map(([value, [label]]) => ({ value, label }));

/** Who did it, by what kind of thing they are and not by what the name reads like. */
function Actor({ entry }: { entry: AuditEntry }) {
	const { actor, actor_kind: kind, actor_person: person } = entry;
	if (kind === "relay") return "The relay";
	if (kind === "cli") return "The command line";
	if (kind === "stranger") return "Somebody not signed in";
	if (kind === "person") return person ? <PersonLink person={{ id: person, name: actor }} /> : actor;
	if (kind === "unknown") {
		return (
			<>
				{actor}
				<span className="cell-sub">From before it was noted what did it</span>
			</>
		);
	}
	const what = kind === "key" ? "Service key" : "A machine";
	return (
		<>
			{actor}
			<span className="cell-sub">{person ? <a href={`#/people/${person}`}>{what === "A machine" ? "A person’s machine" : "A person’s service key"}</a> : what}</span>
		</>
	);
}

export function AuditRows({ entries, label }: { entries: readonly AuditEntry[]; label: string }) {
	const columns: Column<AuditEntry>[] = [
		// A refused entry is an attempt: nothing in it happened.
		{ key: "what", header: "What", cell: entry => <span title={entry.action}>{ACTIONS[entry.action]?.[entry.result === "ok" ? 0 : 1] ?? entry.action}</span> },
		{ key: "target", header: "To what", cell: entry => entry.target },
		{ key: "actor", header: "Who", cell: entry => <Actor entry={entry} /> },
		{
			key: "result",
			header: "Result",
			cell: entry =>
				entry.result === "ok" ? (
					<Status tone="off" mark="ok">Done</Status>
				) : (
					<Status tone="bad" mark="stopped">Refused</Status>
				),
		},
		{
			key: "when",
			header: "When",
			end: true,
			cell: entry => (
				<>
					{moment(entry.at)}
					{entry.address && <span className="cell-sub">from {entry.address}</span>}
				</>
			),
		},
	];
	return <Table label={label} columns={columns} rows={entries} rowKey={entry => String(entry.id)} />;
}

/** The start of a day, or of the day after, as the browser's clock has it. */
function dayStart(value: string, after = false): number | undefined {
	if (!value) return;
	const at = new Date(`${value}T00:00:00`);
	if (after) at.setDate(at.getDate() + 1);
	const time = at.getTime();
	return Number.isNaN(time) || time < 0 ? undefined : time;
}

const PAGE = 100;

export function AuditPage({ query }: { query: URLSearchParams }) {
	const person = query.get("person") ?? "";
	const [action, setAction] = useState("");
	const [result, setResult] = useState<"" | "ok" | "refused">("");
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [problem, setProblem] = useState<string>();

	const filters = {
		...(person ? { person } : {}),
		...(action ? { action } : {}),
		...(result ? { result } : {}),
		...(dayStart(from) !== undefined ? { from: dayStart(from) } : {}),
		...(dayStart(to, true) !== undefined ? { to: dayStart(to, true) } : {}),
	};
	const filtered = Object.keys(filters).length > 0;
	const people = useLoad("audit-people", () => api("people.list", {}));
	const log = usePaged(
		`audit:${JSON.stringify(filters)}`,
		(before?: number) => api("audit.list", { ...filters, limit: PAGE, ...(before !== undefined ? { before } : {}) }),
		entry => entry.id,
	);

	const download = () => {
		setProblem(undefined);
		const range = { ...(filters.from !== undefined ? { from: filters.from } : {}), ...(filters.to !== undefined ? { to: filters.to } : {}) };
		api("audit.export", range).then(
			lines => {
				const url = URL.createObjectURL(new Blob([lines], { type: "application/x-ndjson" }));
				const link = document.createElement("a");
				link.href = url;
				link.download = `omp-mesh-audit-${new Date().toISOString().slice(0, 10)}.jsonl`;
				link.click();
				URL.revokeObjectURL(url);
				notify("The audit log was downloaded.");
			},
			(cause: unknown) => setProblem(explain(cause)),
		);
	};

	return (
		<div className="page">
			<PageHead
				title="Audit log"
				about="What was done, by whom, to what, and whether it was allowed. Refused attempts are kept too. Nobody can edit this log."
				actions={
					<button type="button" className="btn" onClick={download}>
						<Download size={15} aria-hidden /> Export
					</button>
				}
			/>
			{problem && <Failed message={problem} />}
			<Section title="Entries" note="Newest first">
				<div className="filters" role="search" aria-label="Filter the audit log">
					<Select
						label="Person"
						value={person}
						onChange={value => navigate(value ? `#/audit?person=${value}` : "#/audit")}
						options={[{ value: "", label: "Anyone" }, ...(people.data?.items ?? []).map(each => ({ value: each.id, label: choice(each.name, each.github?.login) }))]}
					/>
					<Select label="Action" value={action} onChange={setAction} options={[{ value: "", label: "Any action" }, ...FILTERS]} />
					<Select
						label="Result"
						value={result}
						onChange={value => setResult(value === "ok" || value === "refused" ? value : "")}
						options={[
							{ value: "", label: "Done and refused" },
							{ value: "ok", label: "Done" },
							{ value: "refused", label: "Refused" },
						]}
					/>
					<Field label="From" type="date" value={from} onChange={setFrom} />
					<Field label="To" type="date" value={to} onChange={setTo} />
				</div>
				<p className="section-note">Export gives every entry between these two dates as one JSON object per line; the other filters do not narrow it.</p>
				<Read from={log} rows={8}>
					{({ items, next }) =>
						items.length === 0 ? (
							<Empty title={filtered ? "Nothing matches these filters" : "Nothing recorded yet"}>{filtered ? "Widen the dates or choose Anyone and Any action." : "Changes appear here as they are made."}</Empty>
						) : (
							<>
								<AuditRows entries={items} label="Audit log" />
								{log.problem && <Failed message={log.problem} />}
								{next !== undefined && (
									<div className="actions">
										<button type="button" className="btn" onClick={log.older} aria-disabled={log.busy || undefined}>
											Show older entries
										</button>
									</div>
								)}
							</>
						)
					}
				</Read>
			</Section>
		</div>
	);
}
