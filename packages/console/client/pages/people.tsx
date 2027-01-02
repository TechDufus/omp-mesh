import { type Me, type MetricsRow, type Person, personName } from "@omp-mesh/api";
import { UserPlus } from "lucide-react";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { ago, day } from "../app/format";
import { amount, cost } from "../app/measures";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api, type Days, useStore } from "../app/store";
import { Check, Field, FormDialog, nameProblem, PageHead, Read, Section } from "../app/ui";
import { InviteDialog, Invitations } from "./invite";
import { Login, PersonState, RoleTag } from "./parts";

const COLUMNS: Column<Person>[] = [
	{
		key: "name",
		header: "Name",
		cell: person => (
			<>
				<a href={`#/people/${person.id}`}>{person.name}</a>
				<Login name={person.name} github={person.github?.login} /> <RoleTag role={person.role} />
			</>
		),
		sort: person => person.name,
	},
	{ key: "state", header: "State", cell: person => <PersonState person={person} />, sort: person => (person.state === "active" ? (person.online ? 0 : 1) : person.state === "suspended" ? 2 : 3) },
	{ key: "machines", header: "Machines", cell: person => person.machine_count, sort: person => person.machine_count, end: true },
	{ key: "added", header: "Added", cell: person => day(person.created_at), sort: person => person.created_at, end: true },
];

/** What each did in the period, between who they are and when they were added. */
function withNumbers(rows: ReadonlyMap<string, MetricsRow>, days: Days): Column<Person>[] {
	const none = <span className="muted">Nothing recorded</span>;
	const of = (person: Person) => {
		const row = rows.get(person.id);
		return row && row.active_days > 0 ? row : undefined;
	};
	return [
		...COLUMNS.slice(0, -1),
		{
			key: "cost",
			header: `Est. cost, ${days} days`,
			end: true,
			cell: person => {
				const row = of(person);
				return row ? cost(row.totals) : none;
			},
			sort: person => of(person)?.totals.cost_microusd ?? -1,
		},
		{
			key: "prompts",
			header: `Prompts, ${days} days`,
			end: true,
			cell: person => {
				const row = of(person);
				return row ? amount(row.totals.prompts, "count") : none;
			},
			sort: person => of(person)?.totals.prompts ?? -1,
		},
		{
			key: "last",
			header: "Last activity",
			end: true,
			cell: person => {
				const last = rows.get(person.id)?.last_at;
				return last === undefined ? none : ago(last);
			},
			sort: person => rows.get(person.id)?.last_at ?? 0,
		},
		...COLUMNS.slice(-1),
	];
}

export function PeoplePage({ me }: { me: Me }) {
	const people = useLoad("people", () => api("people.list", {}), 10_000);
	const days = useStore("days");
	const numbers = useLoad(`people:numbers:${days}`, () => api("metrics.people", { days }), 60_000);
	const columns =
		numbers.data?.collecting === "people" ? withNumbers(new Map(numbers.data.rows.flatMap(row => (row.id === undefined ? [] : [[row.id, row] as const]))), days) : COLUMNS;
	const [find, setFind] = useState("");
	const [removed, setRemoved] = useState(false);
	const [adding, setAdding] = useState(false);
	const [inviting, setInviting] = useState(false);
	const relay = useLoad("people:health", () => api("health.get", {}), 60_000);
	const github = relay.data?.github;
	const invites = github !== undefined && github.who !== "organization";
	// Whether there is a second button has to be known first: coming later, it would push this one aside.
	const known = relay.data !== undefined || relay.error !== undefined;
	const add = (
		<>
			<button type="button" className={invites ? "btn" : "btn btn-primary"} style={known ? undefined : { visibility: "hidden" }} onClick={() => setAdding(true)}>
				<UserPlus size={15} aria-hidden /> Add a person
			</button>
			{invites && (
				<button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>
					Invite a GitHub account
				</button>
			)}
		</>
	);

	return (
		<div className="page">
			<PageHead title="People" about="Everyone who can use this relay. Open a person to see which projects they have, why, and on which machines." actions={add} />
			<Read from={people}>
				{({ items }) => {
					const gone = items.filter(person => person.state === "removed").length;
					const needle = find.trim().toLowerCase().replace(/^@/, "");
					const shown = items.filter(
						person =>
							(removed || person.state !== "removed") &&
							(!needle || person.name.toLowerCase().includes(needle) || (person.github?.login.toLowerCase().includes(needle) ?? false)),
					);
					if (items.length === 0) {
						return (
							<Empty title="Nobody yet" action={add}>
								Add the people who should reach each other, then put them on a project.
							</Empty>
						);
					}
					return (
						<Section
							title="Everyone"
							count={shown.length}
							actions={
								<>
									{gone > 0 && <Check label={`Show removed (${gone})`} checked={removed} onChange={setRemoved} />}
									<Field inline label="Find by name" type="search" value={find} onChange={setFind} />
								</>
							}
						>
							{shown.length === 0 ? (
								<Empty title="Nobody matches">No name contains “{find.trim()}”.</Empty>
							) : (
								<Table figures label="People" columns={columns} rows={shown} rowKey={person => person.id} initialSort="name" />
							)}
						</Section>
					);
				}}
			</Read>
			{github && <Invitations />}
			{adding && <AddPerson onClose={() => setAdding(false)} />}
			{inviting && <InviteDialog me={me} people={people.data?.items ?? []} onClose={() => setInviting(false)} />}
		</div>
	);
}

function AddPerson({ onClose }: { onClose: () => void }) {
	const [name, setName] = useState("");
	// The id is made once per dialog: pressing twice adds one person.
	const [id] = useState(() => crypto.randomUUID());
	return (
		<FormDialog
			title="Add a person"
			submit="Add person"
			ready={name !== "" && !nameProblem(personName, name)}
			onClose={onClose}
			onSubmit={async () => {
				const person = await api("people.create", { id, name });
				navigate(`#/people/${person.id}`);
				return `Added ${person.name}. Next, put them on a team or a project.`;
			}}
		>
			<Field
				label="Name"
				value={name}
				onChange={value => setName(value.toLowerCase())}
				autoFocus
				invalid={nameProblem(personName, name)}
				placeholder="alice"
				hint="Others write to them as name@project. A name is used once: nobody else gets it later."
			/>
		</FormDialog>
	);
}
