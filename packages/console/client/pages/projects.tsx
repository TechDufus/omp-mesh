import { name as groupName, type Project } from "@omp-mesh/api";
import { Plus } from "lucide-react";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { listed } from "../app/effects";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { Check, Field, FormDialog, nameProblem, PageHead, Read, Section } from "../app/ui";
import { repositoryList, Visibility } from "./parts";

const COLUMNS: Column<Project>[] = [
	{
		key: "name",
		header: "Project",
		cell: project => (
			<>
				<a href={`#/projects/${project.id}`}>{project.name}</a>
				{project.archived && (
					<>
						{" "}
						<span className="badge">Archived</span>
					</>
				)}
				<span className="cell-sub">{project.repositories.length > 0 ? project.repositories.join(", ") : "No repository"}</span>
			</>
		),
		sort: project => project.name,
	},
	{ key: "people", header: "People", cell: project => project.people_count ?? 0, sort: project => project.people_count ?? 0, end: true },
	{ key: "teams", header: "Teams", cell: project => (project.teams && project.teams.length > 0 ? listed(project.teams.map(team => team.name)) : <span className="muted">None</span>) },
	{ key: "visible", header: "Visible to", cell: project => <Visibility project={project} />, sort: project => (project.hidden ? 1 : 0) },
];

export function ProjectsPage() {
	const projects = useLoad(
		"projects",
		async () => {
			const [list, settings] = await Promise.all([api("projects.list", {}), api("settings.get", {})]);
			return { items: list.items, hidden: settings.new_projects_hidden };
		},
		10_000,
	);
	const [archived, setArchived] = useState(false);
	const [find, setFind] = useState("");
	const [creating, setCreating] = useState(false);
	const create = (
		<button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
			<Plus size={15} aria-hidden /> New project
		</button>
	);
	return (
		<div className="page">
			<PageHead title="Projects" about="A project groups repositories. Access, directly or through a team, lets members’ agents exchange encrypted direct messages on supporting versions." actions={create} />
			<Read from={projects}>
				{({ items }) => {
					const gone = items.filter(project => project.archived).length;
					const needle = find.trim().toLowerCase();
					const shown = items.filter(
						project =>
							(archived || !project.archived) &&
							(!needle || project.name.toLowerCase().includes(needle) || project.repositories.some(repo => repo.toLowerCase().includes(needle))),
					);
					return (
						<Section
							title="All projects"
							count={shown.length}
							actions={
								<>
									{gone > 0 && <Check label={`Show archived (${gone})`} checked={archived} onChange={setArchived} />}
									{items.length > 0 && <Field inline label="Find project or repo" type="search" value={find} onChange={setFind} />}
								</>
							}
						>
							{items.length === 0 ? (
								<Empty title="No projects yet" action={create}>
									Start with one project and its repository, then add the people who work there.
								</Empty>
							) : shown.length === 0 ? (
								<Empty title={needle ? "No project matches" : "Every project is archived"}>{needle ? `Nothing matches “${find.trim()}”.` : undefined}</Empty>
							) : (
								<Table label="Projects" columns={COLUMNS} rows={shown} rowKey={project => project.id} initialSort="name" />
							)}
						</Section>
					);
				}}
			</Read>
			{creating && <NewProject hiddenByDefault={projects.data?.hidden ?? true} onClose={() => setCreating(false)} />}
		</div>
	);
}

function NewProject({ hiddenByDefault, onClose }: { hiddenByDefault: boolean; onClose: () => void }) {
	const [name, setName] = useState("");
	const [repositories, setRepositories] = useState("");
	const [hidden, setHidden] = useState(hiddenByDefault);
	const [id] = useState(() => crypto.randomUUID());
	return (
		<FormDialog
			title="New project"
			submit="Create project"
			ready={name !== "" && !nameProblem(groupName, name)}
			onClose={onClose}
			onSubmit={async () => {
				const project = await api("projects.create", { id, name, repositories: repositoryList(repositories), hidden });
				navigate(`#/projects/${project.id}`);
				return `Created project ${project.name}. Add its people.`;
			}}
		>
			<Field label="Name" value={name} onChange={value => setName(value.toLowerCase())} autoFocus invalid={nameProblem(groupName, name)} placeholder="web-app" hint="Others write to someone on it as name@project." />
			<Field label="Repositories" value={repositories} onChange={setRepositories} lines={3} placeholder="github.com/acme/web-app" hint="One per line: a clone address or host/owner/repository. You can add more later." />
			<Check label="Only the people on it can see it" hint="Otherwise everyone on this relay sees its name and repositories." checked={hidden} onChange={setHidden} />
		</FormDialog>
	);
}
