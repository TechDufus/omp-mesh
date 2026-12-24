import { name as groupName, type Me, type Person, type Project, type TeamDetail } from "@omp-mesh/api";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { changeText, ENDS, type Facts, listed, teamChange, without } from "../app/effects";
import { useOpened } from "../app/opened";
import { day } from "../app/format";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { addedText, Confirm, Field, Figures, FormDialog, nameProblem, PageHead, Read, Section, Select } from "../app/ui";
import { activeAmong, NumbersSection } from "./numbers";
import { choice, Login, mayTouch, PersonLink, PersonState, ProjectLink, RoleTag } from "./parts";

type Member = TeamDetail["members"][number];
type TeamProject = TeamDetail["projects"][number];

/** Everyone on each project with their reasons, to work out who would lose it. */
const peopleOf = (projects: readonly TeamProject[]) => Promise.all(projects.map(async project => ({ project, people: (await api("projects.access", { project: project.id })).items })));

export function TeamPage({ id, me }: { id: string; me: Me }) {
	const team = useLoad(
		`team:${id}`,
		async () => {
			const [detail, people, projects] = await Promise.all([api("teams.get", { team: id }), api("people.list", {}), api("projects.list", {})]);
			return { detail, people: people.items, projects: projects.items };
		},
		10_000,
	);
	return (
		<div className="page">
			{!team.data && <PageHead title="Team" back={{ href: "#/teams", label: "Teams" }} />}
			<Read from={team}>
				{({ detail, people, projects }) => (
					<>
						<PageHead title={detail.name} back={{ href: "#/teams", label: "Teams" }} actions={<TeamActions team={detail} />}>
							<span className="muted">Created {day(detail.created_at)}</span>
						</PageHead>
						<Figures
							items={[
								{ label: "People", value: detail.members.length },
								{ label: "Projects", value: detail.projects.length },
								{ label: "Connected now", value: people.filter(person => person.online && detail.members.some(member => member.id === person.id)).length },
							]}
						/>
						<Members team={detail} people={people} me={me} />
						<Projects team={detail} projects={projects} />
						{/* Last: the numbers arrive later and grow, and would push what is below from under a press. */}
						<NumbersSection
							scope={{ kind: "team", id: detail.id }}
							people={async days => {
								const table = await api("metrics.people", { days });
								return table.collecting === "people" ? activeAmong(table.rows.filter(row => detail.members.some(member => member.id === row.id))) : undefined;
							}}
						/>
					</>
				)}
			</Read>
		</div>
	);
}

const teamFacts = (team: TeamDetail): Facts => ({
	"Its name": team.name,
	"Its people": listed(team.members.map(member => member.name).toSorted()) || "nobody",
	"Its projects": listed(team.projects.map(project => project.name).toSorted()) || "none",
});

const useTeamPage = (team: TeamDetail) => useOpened(team, () => api("teams.get", { team: team.id }), teamFacts);

function DeleteTeam({ team, onClose }: { team: TeamDetail; onClose: () => void }) {
	const { opened, renew } = useTeamPage(team);
	return (
		<Confirm
			title={`Delete team ${opened.name}?`}
			confirm="Delete team"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { projects } = await api("teams.get", { team: opened.id });
				const lines = teamChange(await peopleOf(projects), opened.id);
				return [...lines, "The people stay; only the team goes. This cannot be undone.", ENDS];
			}}
			onConfirm={async () => {
				await api("teams.delete", { team: opened.id, version: opened.version });
				navigate("#/teams");
				return `Deleted team ${opened.name}.`;
			}}
		/>
	);
}

function TeamActions({ team }: { team: TeamDetail }) {
	const [asking, setAsking] = useState<"rename" | "delete">();
	const close = () => setAsking(undefined);
	return (
		<>
			<button type="button" className="btn" onClick={() => setAsking("rename")}>
				Rename
			</button>
			<button type="button" className="btn btn-danger" onClick={() => setAsking("delete")}>
				Delete team
			</button>
			{asking === "rename" && <Rename team={team} onClose={close} />}
			{asking === "delete" && <DeleteTeam team={team} onClose={close} />}
		</>
	);
}

function Rename({ team, onClose }: { team: TeamDetail; onClose: () => void }) {
	const { opened, renew } = useTeamPage(team);
	const [name, setName] = useState<string>(team.name);
	return (
		<FormDialog
			title={`Rename ${opened.name}`}
			submit="Rename"
			ready={name !== "" && name !== opened.name && !nameProblem(groupName, name)}
			onClose={onClose}
			renew={renew}
			onSubmit={async () => {
				await api("teams.rename", { team: opened.id, name, version: opened.version });
				return `Renamed to ${name}.`;
			}}
		>
			<Field label="New name" value={name} onChange={value => setName(value.toLowerCase())} autoFocus invalid={nameProblem(groupName, name)} />
		</FormDialog>
	);
}

function Members({ team, people, me }: { team: TeamDetail; people: readonly Person[]; me: Me }) {
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Member>();
	const others = people.filter(person => person.state !== "removed" && mayTouch(me, person) && !team.members.some(member => member.id === person.id));
	const columns: Column<Member>[] = [
		{
			key: "name",
			header: "Name",
			cell: member => (
				<>
					<PersonLink person={member} />
					<Login name={member.name} github={member.github} /> <RoleTag role={member.role} />
				</>
			),
			sort: member => member.name,
		},
		{ key: "state", header: "State", cell: member => <PersonState person={{ state: member.state, online: people.find(person => person.id === member.id)?.online }} /> },
		{ key: "added", header: "Added", cell: member => addedText(member.by, member.at), sort: member => member.at ?? 0 },
		{
			key: "remove",
			header: "Actions",
			quiet: true,
			end: true,
			cell: member =>
				mayTouch(me, member) && (
					<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(member)}>
						Take off team<span className="sr-only">: {member.name}</span>
					</button>
				),
		},
	];
	const add = others.length > 0 && (
		<button type="button" className="btn" onClick={() => setAdding(true)}>
			Add a person
		</button>
	);
	return (
		<Section title="People" count={team.members.length} actions={team.members.length > 0 && add}>
			{team.members.length === 0 ? (
				<Empty title="Nobody is on this team" action={add}>
					{people.length === 0 ? (
						<>
							Add people under <a href="#/people">People</a> first.
						</>
					) : (
						"Add the people who should get this team’s projects."
					)}
				</Empty>
			) : (
				<Table label={`People on team ${team.name}`} columns={columns} rows={team.members} rowKey={member => member.id} initialSort="name" />
			)}
			{adding && <AddMember team={team} people={others} onClose={() => setAdding(false)} />}
			{removing && <RemoveMember team={team} member={removing} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function RemoveMember({ team, member, onClose }: { team: TeamDetail; member: Member; onClose: () => void }) {
	const { opened, renew } = useTeamPage(team);
	return (
		<Confirm
			title={`Take ${member.name} off team ${opened.name}?`}
			confirm="Take off team"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { items } = await api("people.access", { person: member.id });
				const change = without(items, reason => reason.team?.id === opened.id);
				return [...changeText(member.name, change), ...(change.loses.length > 0 ? [ENDS] : [])];
			}}
			onConfirm={async () => {
				await api("teams.removeMember", { team: opened.id, person: member.id, version: opened.version });
				return `Took ${member.name} off ${opened.name}.`;
			}}
		/>
	);
}

function AddMember({ team, people, onClose }: { team: TeamDetail; people: readonly Person[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const person = people.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Add a person to ${team.name}`}
			submit="Add to team"
			ready={person !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("teams.addMember", { team: team.id, person: chosen });
				return `Added ${person?.name} to ${team.name}.`;
			}}
		>
			<Select
				label="Person"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a person" }, ...people.map(each => ({ value: each.id, label: choice(each.name, each.github?.login) }))]}
				hint={team.projects.length > 0 ? `They get ${team.projects.map(project => project.name).join(", ")}.` : "The team has no project yet."}
			/>
		</FormDialog>
	);
}

function Projects({ team, projects }: { team: TeamDetail; projects: readonly Project[] }) {
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<TeamProject>();
	const others = projects.filter(project => !project.archived && !team.projects.some(mine => mine.id === project.id));
	const columns: Column<TeamProject>[] = [
		{ key: "name", header: "Project", cell: project => <ProjectLink project={project} />, sort: project => project.name },
		{ key: "visible", header: "Visible to", cell: project => (project.hidden ? "Only those on it" : "Everyone here") },
		{ key: "added", header: "Added", cell: project => addedText(project.by, project.at), sort: project => project.at ?? 0 },
		{
			key: "remove",
			header: "Actions",
			quiet: true,
			end: true,
			cell: project => (
				<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(project)}>
					Take away<span className="sr-only">: {project.name}</span>
				</button>
			),
		},
	];
	const add = others.length > 0 && (
		<button type="button" className="btn" onClick={() => setAdding(true)}>
			Give a project
		</button>
	);
	return (
		<Section title="Projects" count={team.projects.length} actions={team.projects.length > 0 && add}>
			{team.projects.length === 0 ? (
				<Empty title="The team has no project" action={add}>
					{projects.length === 0 ? (
						<>
							Create one under <a href="#/projects">Projects</a> first.
						</>
					) : (
						"Give the team a project and everyone on the team is on it."
					)}
				</Empty>
			) : (
				<Table label={`Projects of team ${team.name}`} columns={columns} rows={team.projects} rowKey={project => project.id} initialSort="name" />
			)}
			{adding && <GiveProject team={team} projects={others} onClose={() => setAdding(false)} />}
			{removing && <TakeProject team={team} project={removing} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function TakeProject({ team, project, onClose }: { team: TeamDetail; project: TeamProject; onClose: () => void }) {
	const { opened, renew } = useTeamPage(team);
	return (
		<Confirm
			title={`Take ${project.name} away from team ${opened.name}?`}
			confirm="Take project away"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => [...teamChange(await peopleOf([project]), opened.id), ENDS]}
			onConfirm={async () => {
				await api("teams.removeProject", { team: opened.id, project: project.id, version: opened.version });
				return `Team ${opened.name} no longer has ${project.name}.`;
			}}
		/>
	);
}

function GiveProject({ team, projects, onClose }: { team: TeamDetail; projects: readonly Project[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const project = projects.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Give ${team.name} a project`}
			submit="Give project"
			ready={project !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("teams.addProject", { team: team.id, project: chosen });
				return `Team ${team.name} now has ${project?.name}.`;
			}}
		>
			<Select
				label="Project"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a project" }, ...projects.map(each => ({ value: each.id, label: each.name }))]}
				hint={team.members.length > 0 ? `${team.members.length === 1 ? "The one person" : `All ${team.members.length} people`} on the team will be on it.` : "Nobody is on the team yet."}
			/>
		</FormDialog>
	);
}
