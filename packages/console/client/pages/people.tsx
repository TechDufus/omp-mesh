import { type Person, personName } from "@omp-mesh/api";
import { UserPlus } from "lucide-react";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { day } from "../app/format";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { Check, Field, FormDialog, nameProblem, PageHead, Read } from "../app/ui";
import { PersonState, RoleTag } from "./parts";

const COLUMNS: Column<Person>[] = [
	{
		key: "name",
		header: "Name",
		cell: person => (
			<>
				<a href={`#/people/${person.id}`}>{person.name}</a> <RoleTag role={person.role} />
			</>
		),
		sort: person => person.name,
	},
	{ key: "state", header: "State", cell: person => <PersonState person={person} />, sort: person => (person.state === "active" ? (person.online ? 0 : 1) : person.state === "suspended" ? 2 : 3) },
	{ key: "machines", header: "Machines", cell: person => person.machine_count, sort: person => person.machine_count, end: true },
	{ key: "added", header: "Added", cell: person => day(person.created_at), sort: person => person.created_at, end: true },
];

export function PeoplePage() {
	const people = useLoad("people", () => api("people.list", {}), 10_000);
	const [find, setFind] = useState("");
	const [removed, setRemoved] = useState(false);
	const [adding, setAdding] = useState(false);
	const add = (
		<button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
			<UserPlus size={15} aria-hidden /> Add a person
		</button>
	);

	return (
		<div className="page">
			<PageHead title="People" about="Everyone who can use this relay. Open a person to see which projects they have, why, and on which machines." actions={add} />
			<Read from={people}>
				{({ items }) => {
					const gone = items.filter(person => person.state === "removed").length;
					const shown = items.filter(person => (removed || person.state !== "removed") && person.name.includes(find.trim().toLowerCase()));
					if (items.length === 0) {
						return (
							<Empty title="Nobody yet" action={add}>
								Add the people who should reach each other, then put them on a project.
							</Empty>
						);
					}
					return (
						<div className="section">
							<div className="filters">
								<Field label="Find by name" type="search" value={find} onChange={setFind} />
								{gone > 0 && <Check label={`Show removed (${gone})`} checked={removed} onChange={setRemoved} />}
							</div>
							{shown.length === 0 ? (
								<Empty title="Nobody matches">No name contains “{find.trim()}”.</Empty>
							) : (
								<Table label="People" columns={COLUMNS} rows={shown} rowKey={person => person.id} initialSort="name" />
							)}
						</div>
					);
				}}
			</Read>
			{adding && <AddPerson onClose={() => setAdding(false)} />}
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
