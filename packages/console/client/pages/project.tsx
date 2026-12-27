import type { Me, Person, PersonRef, Project, Reason, Ref, Team } from "@omp-mesh/api";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { changeText, counted, ENDS, listed, teamChange, without } from "../app/effects";
import { useProject, useTeam } from "../app/opened";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { Check, Confirm, Field, Figures, FormDialog, PageHead, Read, Reasons, Section, Select } from "../app/ui";
import { NumbersSection } from "./numbers";
import { choice, Login, mayTouch, PersonLink, PersonState, repositoryList, RoleTag, Visibility, workText } from "./parts";

interface Access {
	person: PersonRef;
	reasons: readonly Reason[];
}

export function ProjectPage({ id, me }: { id: string; me: Me }) {
	const admin = me.rights !== "member";
	const project = useLoad(
		`project:${id}`,
		async () => {
			const [detail, access, presence, people, teams] = await Promise.all([
				api("projects.get", { project: id }),
				api("projects.access", { project: id }),
				api("projects.presence", { project: id }),
				admin ? api("people.list", {}) : { items: [] },
				admin ? api("teams.list", {}) : { items: [] },
			]);
			// The relay lists everyone on the project; only those with a conversation open are working.
			return { detail, access: access.items, presence: presence.items.filter(item => item.conversations.length > 0), people: people.items, teams: teams.items };
		},
		10_000,
	);
	const back = admin ? { href: "#/projects", label: "Projects" } : { href: "#/me", label: "My mesh" };
	return (
		<div className="page">
			{!project.data && <PageHead title="Project" back={back} />}
			<Read from={project}>
				{({ detail, access, presence, people, teams }) => (
					<>
						<PageHead
							title={detail.name}
							back={back}
							about={
								detail.archived
									? "Archived: nobody has access to it. Nothing about it was deleted."
									: detail.hidden
										? "Only the people on it can see that it exists."
										: "Everyone on this relay can see its name and repositories. Only project members see who is working on it and can message each other."
							}
							actions={admin && <ProjectActions project={detail} />}
						>
							<Visibility project={detail} />
							{detail.archived && <span className="badge">Archived</span>}
						</PageHead>
						<Figures
							items={[
								{ label: "People", value: access.length },
								{ label: "Connected now", value: presence.length },
								{ label: "Repositories", value: detail.repositories.length },
							]}
						/>
						<People project={detail} access={access} people={people} me={me} />
						{admin && <Teams project={detail} teams={teams} />}
						<Repositories project={detail} admin={admin} />
						<Section title="Working now">
							{presence.length === 0 ? (
								<Empty title="Nobody is connected to it right now">People appear here while omp is open in one of its repositories.</Empty>
							) : (
								<ul className="row-list">
									{presence.map(item => (
										<li key={item.person.id}>
											<div className="row-main">
												<span className="row-title">{admin ? <PersonLink person={item.person} /> : item.person.name}</span>
												<span className="cell-sub">{workText(item.conversations)}</span>
											</div>
										</li>
									))}
								</ul>
							)}
						</Section>
						{/* Last: the numbers arrive later and grow, and would push what is below from under a press. */}
						{admin && <NumbersSection scope={{ kind: "project", id: detail.id }} />}
					</>
				)}
			</Read>
		</div>
	);
}

/** Who would lose the project, as the relay says now. */
async function losing(project: Project): Promise<string> {
	const names = (await api("projects.access", { project: project.id })).items.map(item => item.person.name).toSorted();
	return names.length > 0 ? `${listed(names)} ${names.length === 1 ? "loses" : "lose"} ${project.name}.` : "Nobody is on it.";
}

interface ProjectDialog {
	project: Project;
	onClose: () => void;
}

function ChangeVisibility({ project, onClose }: ProjectDialog) {
	const { opened, renew } = useProject(project);
	// What was asked for, whatever becomes of the project meanwhile.
	const [hidden] = useState(!project.hidden);
	return (
		<Confirm
			gives={!hidden}
			title={hidden ? `Show ${opened.name} only to its people?` : `Open ${opened.name} to everyone?`}
			confirm={hidden ? "Show only to its people" : "Open to everyone"}
			onClose={onClose}
			ready={opened.hidden !== hidden}
			of={opened.version}
			renew={renew}
			effects={async () =>
				hidden
					? [`People who are not on ${opened.name} no longer see it.`, "Nobody on it loses anything."]
					: [`Everyone on this relay will see the name ${opened.name} and its repositories.`, "Only project members can see who is working on it and exchange direct messages."]
			}
			onConfirm={async () => {
				await api("projects.update", { project: opened.id, version: opened.version, hidden });
				return hidden ? `${opened.name} is now visible only to its people.` : `${opened.name} is now open to everyone here.`;
			}}
		/>
	);
}

function Archive({ project, onClose }: ProjectDialog) {
	const { opened, renew } = useProject(project);
	const [archived] = useState(!project.archived);
	return (
		<Confirm
			gives={!archived}
			title={archived ? `Archive ${opened.name}?` : `Bring ${opened.name} back?`}
			confirm={archived ? "Archive project" : "Bring back"}
			onClose={onClose}
			ready={opened.archived !== archived}
			of={opened.version}
			renew={renew}
			effects={async () =>
				archived
					? [await losing(opened), ENDS, "Nothing is deleted. You can bring the project back, with the same people and teams."]
					: [`The people and teams that were on ${opened.name} get it back.`, "Their conversations connect to it again by themselves."]
			}
			onConfirm={async () => {
				await api("projects.update", { project: opened.id, version: opened.version, archived });
				return archived ? `Archived ${opened.name}.` : `${opened.name} is back.`;
			}}
		/>
	);
}

function DeleteProject({ project, onClose }: ProjectDialog) {
	const { opened, renew } = useProject(project);
	return (
		<Confirm
			title={`Delete ${opened.name}?`}
			confirm="Delete project"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => [await losing(opened), "The record of messages sent for it is deleted too.", "This cannot be undone. To stop it without losing anything, archive it instead."]}
			onConfirm={async () => {
				await api("projects.delete", { project: opened.id, version: opened.version });
				navigate("#/projects");
				return `Deleted ${opened.name}.`;
			}}
		/>
	);
}

function ProjectActions({ project }: { project: Project }) {
	const [asking, setAsking] = useState<"visibility" | "archive" | "delete">();
	const close = () => setAsking(undefined);
	return (
		<>
			{!project.archived && (
				<button type="button" className="btn" onClick={() => setAsking("visibility")}>
					{project.hidden ? "Open to everyone" : "Show only to its people"}
				</button>
			)}
			<button type="button" className="btn" onClick={() => setAsking("archive")}>
				{project.archived ? "Bring back" : "Archive"}
			</button>
			<button type="button" className="btn btn-danger" onClick={() => setAsking("delete")}>
				Delete
			</button>
			{asking === "visibility" && <ChangeVisibility project={project} onClose={close} />}
			{asking === "archive" && <Archive project={project} onClose={close} />}
			{asking === "delete" && <DeleteProject project={project} onClose={close} />}
		</>
	);
}

function People({ project, access, people, me }: { project: Project; access: readonly Access[]; people: readonly Person[]; me: Me }) {
	const admin = me.rights !== "member";
	const [history, setHistory] = useState(false);
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Access>();
	const direct = new Set(access.filter(item => item.reasons.some(reason => reason.via === "direct")).map(item => item.person.id));
	const open = people.filter(person => person.state !== "removed" && mayTouch(me, person) && !direct.has(person.id));
	const columns: Column<Access>[] = [
		{
			key: "name",
			header: "Name",
			cell: item => (
				<>
					{admin ? <PersonLink person={item.person} /> : item.person.name}
					<Login name={item.person.name} github={item.person.github} /> <RoleTag role={item.person.role} />
					{item.person.state !== "active" && (
						<span className="cell-sub">
							<PersonState person={item.person} />
						</span>
					)}
				</>
			),
			sort: item => item.person.name,
		},
		{ key: "why", header: "Why", cell: item => <Reasons reasons={item.reasons} history={history} /> },
		...(admin
			? [
					{
						key: "change",
						header: "Actions",
						quiet: true,
						end: true,
						cell: (item: Access) =>
							direct.has(item.person.id) &&
							mayTouch(me, item.person) && (
								<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(item)}>
									Remove direct access<span className="sr-only"> of {item.person.name}</span>
								</button>
							),
					},
				]
			: []),
	];
	const add = admin && !project.archived && open.length > 0 && (
		<button type="button" className="btn" onClick={() => setAdding(true)}>
			Add a person
		</button>
	);
	return (
		<Section title="People" count={access.length} actions={access.length > 0 && add}>
			{access.length === 0 ? (
				<Empty title="Nobody is on it" action={add}>
					{project.archived ? "An archived project is closed to everyone." : "Add people here, or give the project to a team."}
				</Empty>
			) : (
				<>
					<Table label={`People on ${project.name} and why`} columns={columns} rows={access} rowKey={item => item.person.id} initialSort="name" />
					<Check label="Show who added them, and when" checked={history} onChange={setHistory} />
				</>
			)}
			{adding && <AddPerson project={project} people={open} onClose={() => setAdding(false)} />}
			{removing && <RemovePerson project={project} person={removing.person} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function RemovePerson({ project, person, onClose }: { project: Project; person: Ref; onClose: () => void }) {
	const { opened, renew } = useProject(project);
	return (
		<Confirm
			title={`Remove ${person.name} from ${opened.name}?`}
			confirm="Remove direct access"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { items } = await api("people.access", { person: person.id });
				const change = without(items, (reason, each) => each.id === opened.id && reason.via === "direct");
				return [...changeText(person.name, change), ...(change.loses.length > 0 ? [ENDS] : [])];
			}}
			onConfirm={async () => {
				const { remains } = await api("projects.removePerson", { project: opened.id, person: person.id, version: opened.version });
				return remains.length > 0 ? `${person.name} is no longer added directly, and still has ${opened.name}.` : `${person.name} no longer has ${opened.name}.`;
			}}
		/>
	);
}

function AddPerson({ project, people, onClose }: { project: Project; people: readonly Person[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const person = people.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Add a person to ${project.name}`}
			submit="Add to project"
			ready={person !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("projects.addPerson", { project: project.id, person: chosen });
				return `Added ${person?.name} to ${project.name}.`;
			}}
		>
			<Select
				label="Person"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a person" }, ...people.map(each => ({ value: each.id, label: choice(each.name, each.github?.login) }))]}
				hint="They can see who is working on the project. Their agents can exchange encrypted direct messages with other members on supporting versions."
			/>
		</FormDialog>
	);
}

function Teams({ project, teams }: { project: Project; teams: readonly Team[] }) {
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Team>();
	const linked = project.teams ?? [];
	const others = teams.filter(team => !linked.some(each => each.id === team.id));
	const add = !project.archived && others.length > 0 && (
		<button type="button" className="btn" onClick={() => setAdding(true)}>
			Give to a team
		</button>
	);
	return (
		<Section title="Teams" count={linked.length} actions={linked.length > 0 && add}>
			{linked.length === 0 ? (
				<Empty title="No team has it" action={add}>
					{teams.length === 0 ? (
						<>
							A <a href="#/teams">team</a> gives the same projects to several people at once.
						</>
					) : (
						"Give it to a team and everyone on the team is on it."
					)}
				</Empty>
			) : (
				<ul className="row-list">
					{linked.map(team => (
						<li key={team.id}>
							<a className="row-title row-main" href={`#/teams/${team.id}`}>
								{team.name}
							</a>
							<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(teams.find(each => each.id === team.id))}>
								Take away<span className="sr-only"> from {team.name}</span>
							</button>
						</li>
					))}
				</ul>
			)}
			{adding && <GiveTeam project={project} teams={others} onClose={() => setAdding(false)} />}
			{removing && <TakeFromTeam project={project} team={removing} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function TakeFromTeam({ project, team, onClose }: { project: Project; team: Team; onClose: () => void }) {
	const { opened, renew } = useTeam(team);
	return (
		<Confirm
			title={`Take ${project.name} away from team ${opened.name}?`}
			confirm="Take project away"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { items } = await api("projects.access", { project: project.id });
				return [...teamChange([{ project, people: items }], opened.id), ENDS];
			}}
			onConfirm={async () => {
				await api("teams.removeProject", { team: opened.id, project: project.id, version: opened.version });
				return `Team ${opened.name} no longer has ${project.name}.`;
			}}
		/>
	);
}

function GiveTeam({ project, teams, onClose }: { project: Project; teams: readonly Team[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const team = teams.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Give ${project.name} to a team`}
			submit="Give project"
			ready={team !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("teams.addProject", { team: chosen, project: project.id });
				return `Team ${team?.name} now has ${project.name}.`;
			}}
		>
			<Select
				label="Team"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a team" }, ...teams.map(each => ({ value: each.id, label: each.name }))]}
				hint={team ? `${counted(team.member_count, "person", "people")} on it will get ${project.name}.` : undefined}
			/>
		</FormDialog>
	);
}

function Repositories({ project, admin }: { project: Project; admin: boolean }) {
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<string>();
	const add = admin && !project.archived && (
		<button type="button" className="btn" onClick={() => setAdding(true)}>
			Add repositories
		</button>
	);
	return (
		<Section title="Repositories" count={project.repositories.length} actions={project.repositories.length > 0 && add} note="omp connects by itself when somebody on the project works in one of these.">
			{project.repositories.length === 0 ? (
				<Empty title="No repository" action={add}>
					Until it has one, nobody’s conversation connects to this project.
				</Empty>
			) : (
				<ul className="row-list">
					{project.repositories.map(repository => (
						<li key={repository}>
							<code className="row-main">{repository}</code>
							{admin && (
								<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(repository)}>
									Remove<span className="sr-only"> {repository}</span>
								</button>
							)}
						</li>
					))}
				</ul>
			)}
			{adding && <AddRepositories project={project} onClose={() => setAdding(false)} />}
			{removing && <RemoveRepository project={project} repository={removing} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function RemoveRepository({ project, repository, onClose }: { project: Project; repository: string; onClose: () => void }) {
	const { opened, renew } = useProject(project);
	return (
		<Confirm
			title={`Remove ${repository}?`}
			confirm="Remove repository"
			onClose={onClose}
			ready={opened.repositories.includes(repository)}
			of={opened.version}
			renew={renew}
			effects={async () => [`Conversations in ${repository} no longer connect to ${opened.name}.`, "Nobody is removed from the project, and nothing in the repository changes."]}
			onConfirm={async () => {
				await api("projects.removeRepository", { project: opened.id, repository, version: opened.version });
				return `Removed ${repository}.`;
			}}
		/>
	);
}

function AddRepositories({ project, onClose }: { project: Project; onClose: () => void }) {
	const [value, setValue] = useState("");
	const repositories = repositoryList(value);
	return (
		<FormDialog
			title={`Add repositories to ${project.name}`}
			submit="Add"
			ready={repositories.length > 0}
			onClose={onClose}
			onSubmit={async () => {
				await api("projects.addRepositories", { project: project.id, repositories });
				return `Added ${counted(repositories.length, "repository", "repositories")}.`;
			}}
		>
			<Field label="Repositories" value={value} onChange={setValue} lines={3} autoFocus placeholder="github.com/acme/web-app" hint="One per line: a clone address or host/owner/repository." />
		</FormDialog>
	);
}
