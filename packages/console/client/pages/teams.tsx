import { name as groupName, type Team } from "@omp-mesh/api";
import { Plus } from "lucide-react";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { day } from "../app/format";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { Field, FormDialog, nameProblem, PageHead, Read, Section } from "../app/ui";

const COLUMNS: Column<Team>[] = [
	{ key: "name", header: "Team", cell: team => <a href={`#/teams/${team.id}`}>{team.name}</a>, sort: team => team.name },
	{ key: "people", header: "People", cell: team => team.member_count, sort: team => team.member_count, end: true },
	{ key: "projects", header: "Projects", cell: team => team.project_count, sort: team => team.project_count, end: true },
	{ key: "created", header: "Created", cell: team => day(team.created_at), sort: team => team.created_at, end: true },
];

export function TeamsPage() {
	const teams = useLoad("teams", () => api("teams.list", {}), 10_000);
	const [creating, setCreating] = useState(false);
	const create = (
		<button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
			<Plus size={15} aria-hidden /> New team
		</button>
	);
	return (
		<div className="page">
			<PageHead title="Teams" about="A team gives the same projects to several people at once. Somebody who joins the team gets them; somebody who leaves loses what only the team gave." actions={create} />
			<Read from={teams}>
				{({ items }) => (
					<Section title="All teams" count={items.length}>
						{items.length === 0 ? (
							<Empty title="No teams yet" action={create}>
								Teams are optional: you can also add people to projects one by one.
							</Empty>
						) : (
							<Table label="Teams" columns={COLUMNS} rows={items} rowKey={team => team.id} initialSort="name" />
						)}
					</Section>
				)}
			</Read>
			{creating && <NewTeam onClose={() => setCreating(false)} />}
		</div>
	);
}

function NewTeam({ onClose }: { onClose: () => void }) {
	const [name, setName] = useState("");
	const [id] = useState(() => crypto.randomUUID());
	return (
		<FormDialog
			title="New team"
			submit="Create team"
			ready={name !== "" && !nameProblem(groupName, name)}
			onClose={onClose}
			onSubmit={async () => {
				const team = await api("teams.create", { id, name });
				navigate(`#/teams/${team.id}`);
				return `Created team ${team.name}. Add its people and projects.`;
			}}
		>
			<Field label="Name" value={name} onChange={value => setName(value.toLowerCase())} autoFocus invalid={nameProblem(groupName, name)} placeholder="platform" />
		</FormDialog>
	);
}
