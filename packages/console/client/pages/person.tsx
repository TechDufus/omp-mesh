import { type Machine, type Me, type PersonDetail, personName, type Project, type Role, type Team } from "@omp-mesh/api";
import { useState } from "react";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { type Access, changeText, counted, ENDS, listed, without } from "../app/effects";
import { usePerson, useProject, useTeam } from "../app/opened";
import { ago, day } from "../app/format";
import { useLoad } from "../app/query";
import { api } from "../app/store";
import { Check, Confirm, Field, Figures, FormDialog, nameProblem, PageHead, Read, Reasons, Section, Select } from "../app/ui";
import { AuditRows } from "./audit";
import { NumbersSection } from "./numbers";
import { PersonGithub } from "./account";
import { PersonPasskeys } from "./passkeys";
import { Machines, mayTouch, PersonState, ProjectLink, RoleTag } from "./parts";

export function PersonPage({ id, me }: { id: string; me: Me }) {
	const person = useLoad(
		`person:${id}`,
		async () => {
			const [detail, access, machines, history, teams, projects, health] = await Promise.all([
				api("people.get", { person: id }),
				api("people.access", { person: id }),
				api("people.machines", { person: id }),
				api("audit.list", { person: id, limit: 8 }),
				api("teams.list", {}),
				api("projects.list", {}),
				api("health.get", {}),
			]);
			return { detail, access: access.items, machines: machines.items, history: history.items, teams: teams.items, projects: projects.items, github: health.github !== undefined };
		},
		10_000,
	);
	return (
		<div className="page">
			{!person.data && <PageHead title="Person" back={{ href: "#/people", label: "People" }} />}
			<Read from={person}>
				{({ detail, access, machines, history, teams, projects, github }) => {
					const may = mayTouch(me, detail);
					const gone = detail.state === "removed";
					return (
						<>
							<PageHead title={detail.name} back={{ href: "#/people", label: "People" }} actions={<PersonActions person={detail} me={me} may={may} />}>
								<PersonState person={detail} />
								<RoleTag role={detail.role} />
								<span className="muted">Added {day(detail.created_at)}</span>
								{detail.id === me.id && <span className="muted">This is you</span>}
							</PageHead>
							{!may && <p className="section-note">Only an owner can change an owner or an admin.</p>}
							{detail.state === "suspended" && (
								<p className="section-note">
									Suspended: signed out, machines disconnected, and on no project.{detail.suspended_for.length > 0 && ` Because ${listed(detail.suspended_for.map(reason => SUSPENDED_BECAUSE[reason]))}.`}
								</p>
							)}
							{(github || detail.github) && <PersonGithub person={detail} me={me} may={may} />}
							{me.rights === "owner" && <PersonPasskeys person={detail} me={me} />}
							{!gone && (
								<Figures
									items={[
										{ label: "Projects", value: access.length },
										{ label: "Teams", value: detail.teams.length },
										{ label: "Machines connected", value: `${machines.filter(machine => machine.conversations.length > 0).length} of ${machines.filter(machine => machine.removed_at === undefined).length}` },
										{ label: "Last seen", value: lastSeen(machines) },
									]}
								/>
							)}
							{gone ? (
								<Empty title={`${detail.name} was removed`}>They have no project and no machine. The name stays taken. Restoring brings the person back with neither.</Empty>
							) : (
								<>
									<AccessSection person={detail} access={access} projects={projects} may={may} />
									<TeamsSection person={detail} access={access} teams={teams} may={may} />
								</>
							)}
							{(!gone || machines.length > 0) && (
								<Section title="Machines" count={machines.filter(machine => machine.removed_at === undefined).length}>
									{machines.length === 0 ? (
										<Empty title="No machine yet">
											{detail.id === me.id ? (
												<>
													Connect yours under <a href="#/me">My mesh</a>.
												</>
											) : (
												<>
													Whoever has a shell on the relay’s machine makes their first join code with <code>omp-mesh-relay invite --member {detail.name}</code>.
												</>
											)}
										</Empty>
									) : (
										<Machines machines={machines} remove={() => may} own={detail.id === me.id} />
									)}
								</Section>
							)}
							<Section title="Recent history" actions={<a href={`#/audit?person=${detail.id}`}>All of it in the audit log</a>}>
								{history.length === 0 ? <Empty title="Nothing recorded yet" /> : <AuditRows entries={history} label={`History of ${detail.name}`} />}
							</Section>
							{/* Last: the numbers arrive later and grow, and would push what is below from under a press. */}
							<NumbersSection scope={{ kind: "person", id: detail.id }} extra={me.rights === "owner" && <DeleteNumbers person={detail} />} />
						</>
					);
				}}
			</Read>
		</div>
	);
}

function DeleteNumbers({ person }: { person: PersonDetail }) {
	const [asking, setAsking] = useState(false);
	return (
		<div className="actions">
			<button type="button" className="btn btn-danger" onClick={() => setAsking(true)}>
				Delete {person.name}’s numbers
			</button>
			{asking && (
				<Confirm
					title={`Delete everything recorded about ${person.name}?`}
					confirm="Delete numbers"
					onClose={() => setAsking(false)}
					effects={async () => [
						`Every number kept per person for ${person.name} is deleted at once. It cannot be brought back.`,
						"What was counted stays in the sums of projects and of the relay, without their name.",
						`Their access does not change. While they stay on, new numbers are recorded from now on.`,
					]}
					onConfirm={async () => {
						await api("people.deleteMetrics", { person: person.id });
						return `Deleted the numbers of ${person.name}.`;
					}}
				/>
			)}
		</div>
	);
}

function lastSeen(machines: readonly Machine[]): string {
	if (machines.some(machine => machine.conversations.length > 0)) return "Now";
	const last = Math.max(...machines.map(machine => machine.last_seen_at ?? 0), 0);
	return last > 0 ? ago(last) : "Never";
}

type Asking = "rename" | "role" | "suspend" | "lift" | "remove" | "restore";

/** Why somebody is suspended and what lifts it, one clause for each reason. */
const SUSPENDED_BECAUSE: Record<PersonDetail["suspended_for"][number], string> = {
	admin: "an admin suspended them, which an admin lifts",
	not_in_org: "GitHub says they are not in the organization, which lifts by itself when they are back",
	invite_ended: "their invitation ended, which a later end date lifts",
};

/** Whether an admin's own suspension holds, which is an admin's to lift; the others follow GitHub and the invitation. */
const liftable = (person: PersonDetail) => person.state === "suspended" && (person.suspended_for.includes("admin") || person.suspended_for.length === 0);

const ROLE_NAMED: Readonly<Record<Role, string>> = { member: "a member", admin: "an admin", owner: "an owner" };

/** The buttons for whoever may change this person; an open dialog outlasts the button that opened it. */
function PersonActions({ person, me, may }: { person: PersonDetail; me: Me; may: boolean }) {
	const [asking, setAsking] = useState<Asking>();
	const close = () => setAsking(undefined);
	const button = (what: Asking, label: string, danger?: boolean) => (
		<button type="button" className={danger ? "btn btn-danger" : "btn"} onClick={() => setAsking(what)}>
			{label}
		</button>
	);
	return (
		<>
			{may && person.state === "removed" && button("restore", `Restore ${person.name}`)}
			{may && person.state !== "removed" && (
				<>
					{person.machine_count === 0 && button("rename", "Rename")}
					{me.rights === "owner" && button("role", "Change role")}
					{liftable(person) ? button("lift", "Lift suspension") : button("suspend", "Suspend", true)}
					{button("remove", "Remove", true)}
				</>
			)}
			{asking === "rename" && <Rename person={person} onClose={close} />}
			{asking === "role" && <ChangeRole person={person} onClose={close} />}
			{asking === "suspend" && <Suspend person={person} onClose={close} />}
			{asking === "lift" && <Lift person={person} onClose={close} />}
			{asking === "remove" && <Remove person={person} onClose={close} />}
			{asking === "restore" && <Restore person={person} onClose={close} />}
		</>
	);
}

interface PersonDialog {
	person: PersonDetail;
	onClose: () => void;
}

function Suspend({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	return (
		<Confirm
			title={`Suspend ${opened.name}?`}
			confirm="Suspend"
			onClose={onClose}
			ready={opened.state !== "removed" && !opened.suspended_for.includes("admin")}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { items } = await api("people.access", { person: opened.id });
				return [
					`${opened.name} is signed out of the console and their machines are disconnected at once.`,
					"Messages they sent that nobody has read yet are withdrawn.",
					items.length > 0 ? `While suspended they are on no project: ${listed(items.map(item => item.project.name).toSorted())} are closed to them.` : "They are on no project now.",
					"Nothing is deleted. Lifting the suspension brings it all back, and their machines reconnect by themselves.",
				];
			}}
			onConfirm={async () => {
				await api("people.suspend", { person: opened.id, version: opened.version });
				return `Suspended ${opened.name}.`;
			}}
		/>
	);
}

function Lift({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	return (
		<Confirm
			gives
			title={`Lift the suspension of ${opened.name}?`}
			confirm="Let them back in"
			onClose={onClose}
			ready={liftable(opened)}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const others = opened.suspended_for.filter(reason => reason !== "admin");
				if (others.length > 0) {
					return [`${opened.name} stays suspended all the same, because ${listed(others.map(reason => SUSPENDED_BECAUSE[reason]))}. Only the admin’s suspension is lifted.`];
				}
				return [
					`${opened.name} can sign in again, as ${ROLE_NAMED[opened.role]}.`,
					opened.teams.length > 0 ? `They are back in ${listed(opened.teams.map(team => `team ${team.name}`))} and on every project they had.` : "They are back on every project they had.",
					"Their machines reconnect by themselves.",
				];
			}}
			onConfirm={async () => {
				await api("people.unsuspend", { person: opened.id, version: opened.version });
				return `Lifted the suspension of ${opened.name}.`;
			}}
		/>
	);
}

function Remove({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	return (
		<Confirm
			title={`Remove ${opened.name}?`}
			confirm="Remove person"
			onClose={onClose}
			ready={opened.state !== "removed"}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const [{ items }, detail] = await Promise.all([api("people.access", { person: opened.id }), api("people.get", { person: opened.id })]);
				return [
					items.length > 0 ? `${opened.name} loses ${listed(items.map(item => item.project.name).toSorted())}.` : `${opened.name} is on no project.`,
					...(detail.role !== "member" ? [`${opened.name} is ${ROLE_NAMED[detail.role]} now, and stops being one.`] : []),
					...(detail.teams.length > 0 ? [`${opened.name} leaves ${listed(detail.teams.map(team => `team ${team.name}`))}.`] : []),
					detail.machine_count > 0 ? `${counted(detail.machine_count, "machine")} of theirs ${detail.machine_count === 1 ? "is" : "are"} removed and would need a new code.` : "They have no machine.",
					`The name ${opened.name} is never given to anyone else. They can be restored, with no project and no machine.`,
				];
			}}
			onConfirm={async () => {
				await api("people.remove", { person: opened.id, version: opened.version });
				return `Removed ${opened.name}.`;
			}}
		/>
	);
}

function Restore({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	return (
		<Confirm
			gives
			title={`Restore ${opened.name}?`}
			confirm="Restore"
			onClose={onClose}
			ready={opened.state === "removed"}
			of={opened.version}
			renew={renew}
			effects={async () => [
				`${opened.name} is back as ${ROLE_NAMED[opened.role]}, with no project and no machine.`,
				...(opened.github ? [`They can sign in again with GitHub as @${opened.github.login}.`] : []),
			]}
			onConfirm={async () => {
				await api("people.restore", { person: opened.id, version: opened.version });
				return `${opened.name} is back, with no project and no machine.`;
			}}
		/>
	);
}

function Rename({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	const [name, setName] = useState<string>(person.name);
	return (
		<FormDialog
			title={`Rename ${opened.name}`}
			submit="Rename"
			ready={name !== "" && name !== opened.name && !nameProblem(personName, name)}
			onClose={onClose}
			renew={renew}
			onSubmit={async () => {
				await api("people.rename", { person: opened.id, name, version: opened.version });
				return `Renamed to ${name}.`;
			}}
		>
			<Field
				label="New name"
				value={name}
				onChange={value => setName(value.toLowerCase())}
				autoFocus
				invalid={nameProblem(personName, name)}
				hint={`Possible only while they have no machine. ${opened.name} stays taken.`}
			/>
		</FormDialog>
	);
}

const ROLE_CAN: Readonly<Record<Role, string>> = {
	member: "uses the mesh and sees their own projects and machines.",
	admin: "also manages people, teams, projects, machines and keys, and reads the audit log. Never message text.",
	owner: "also changes roles and settings, makes backups, and can change other owners and admins.",
};

function ChangeRole({ person, onClose }: PersonDialog) {
	const { opened, renew } = usePerson(person);
	const [role, setRole] = useState<Role>(person.role);
	return (
		<FormDialog
			title={`Role of ${opened.name}`}
			submit="Change role"
			ready={role !== opened.role}
			onClose={onClose}
			renew={renew}
			onSubmit={async () => {
				await api("people.setRole", { person: opened.id, role, version: opened.version });
				return `${opened.name} is now ${ROLE_NAMED[role]}.`;
			}}
		>
			<Select
				label="Role"
				value={role}
				autoFocus
				onChange={value => setRole(value === "owner" || value === "admin" ? value : "member")}
				options={[
					{ value: "member", label: "Member" },
					{ value: "admin", label: "Admin" },
					{ value: "owner", label: "Owner" },
				]}
			/>
			<p>
				A {role} {ROLE_CAN[role]}
			</p>
		</FormDialog>
	);
}

function AccessSection({ person, access, projects, may }: { person: PersonDetail; access: readonly Access[]; projects: readonly Project[]; may: boolean }) {
	const [history, setHistory] = useState(false);
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Project>();
	const direct = new Set(access.filter(item => item.reasons.some(reason => reason.via === "direct")).map(item => item.project.id));
	const open = projects.filter(project => !project.archived && !direct.has(project.id));
	const columns: Column<Access>[] = [
		{ key: "project", header: "Project", cell: item => <ProjectLink project={item.project} />, sort: item => item.project.name },
		{ key: "why", header: "Why", cell: item => <Reasons reasons={item.reasons} history={history} /> },
		{
			key: "change",
			header: "Actions",
			quiet: true,
			end: true,
			cell: item =>
				may &&
				direct.has(item.project.id) && (
					<button type="button" className="btn btn-small btn-danger" onClick={() => setRemoving(projects.find(each => each.id === item.project.id))}>
						Remove direct access<span className="sr-only"> to {item.project.name}</span>
					</button>
				),
		},
	];
	return (
		<Section
			title="Access"
			count={access.length}
			actions={
				may &&
				open.length > 0 && (
					<button type="button" className="btn" onClick={() => setAdding(true)}>
						Add to a project
					</button>
				)
			}
		>
			{access.length === 0 ? (
				<Empty title="On no project">
					{person.state === "suspended" ? "A suspended person has no access." : "They reach nobody yet. Add them to a project, or to a team that has one."}
				</Empty>
			) : (
				<>
					<Table label={`Projects of ${person.name} and why`} columns={columns} rows={access} rowKey={item => item.project.id} initialSort="project" />
					<Check label="Show who added them, and when" checked={history} onChange={setHistory} />
				</>
			)}
			{adding && <AddToProject person={person} projects={open} onClose={() => setAdding(false)} />}
			{removing && <RemoveDirect person={person} project={removing} onClose={() => setRemoving(undefined)} />}
		</Section>
	);
}

function RemoveDirect({ person, project, onClose }: { person: PersonDetail; project: Project; onClose: () => void }) {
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

function AddToProject({ person, projects, onClose }: { person: PersonDetail; projects: readonly Project[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const project = projects.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Add ${person.name} to a project`}
			submit="Add to project"
			ready={project !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("projects.addPerson", { project: chosen, person: person.id });
				return `Added ${person.name} to ${project?.name}.`;
			}}
		>
			<Select
				label="Project"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a project" }, ...projects.map(each => ({ value: each.id, label: each.name }))]}
				hint="Project members see who is working on it. Their agents can exchange encrypted direct messages on supporting versions."
			/>
		</FormDialog>
	);
}

function LeaveTeam({ person, team, onClose }: { person: PersonDetail; team: Team; onClose: () => void }) {
	const { opened, renew } = useTeam(team);
	return (
		<Confirm
			title={`Take ${person.name} off team ${opened.name}?`}
			confirm="Take off team"
			onClose={onClose}
			of={opened.version}
			renew={renew}
			effects={async () => {
				const { items } = await api("people.access", { person: person.id });
				const change = without(items, reason => reason.team?.id === opened.id);
				return [...changeText(person.name, change), ...(change.loses.length > 0 ? [ENDS] : [])];
			}}
			onConfirm={async () => {
				await api("teams.removeMember", { team: opened.id, person: person.id, version: opened.version });
				return `Took ${person.name} off ${opened.name}.`;
			}}
		/>
	);
}

function TeamsSection({ person, access, teams, may }: { person: PersonDetail; access: readonly Access[]; teams: readonly Team[]; may: boolean }) {
	const [adding, setAdding] = useState(false);
	const [leaving, setLeaving] = useState<Team>();
	const others = teams.filter(team => !person.teams.some(mine => mine.id === team.id));
	return (
		<Section
			title="Teams"
			count={person.teams.length}
			actions={
				may &&
				others.length > 0 && (
					<button type="button" className="btn" onClick={() => setAdding(true)}>
						Add to a team
					</button>
				)
			}
		>
			{person.teams.length === 0 ? (
				<Empty title="In no team">
					{teams.length === 0 ? (
						<>
							There are no teams yet. <a href="#/teams">Create one</a> to give several people the same projects.
						</>
					) : (
						"A team gives its projects to everyone on it."
					)}
				</Empty>
			) : (
				<ul className="row-list">
					{person.teams.map(team => {
						const gives = access.filter(item => item.reasons.some(reason => reason.team?.id === team.id)).map(item => item.project.name);
						return (
							<li key={team.id}>
								<div className="row-main">
									<a className="row-title" href={`#/teams/${team.id}`}>
										{team.name}
									</a>
									<span className="cell-sub">{gives.length > 0 ? `Gives ${listed(gives.toSorted())}` : "Gives no project at the moment"}</span>
								</div>
								{may && (
									<button type="button" className="btn btn-small btn-danger" onClick={() => setLeaving(teams.find(each => each.id === team.id))}>
										Take off team<span className="sr-only"> {team.name}</span>
									</button>
								)}
							</li>
						);
					})}
				</ul>
			)}
			{adding && <AddToTeam person={person} teams={others} onClose={() => setAdding(false)} />}
			{leaving && <LeaveTeam person={person} team={leaving} onClose={() => setLeaving(undefined)} />}
		</Section>
	);
}

function AddToTeam({ person, teams, onClose }: { person: PersonDetail; teams: readonly Team[]; onClose: () => void }) {
	const [chosen, setChosen] = useState("");
	const team = teams.find(each => each.id === chosen);
	return (
		<FormDialog
			title={`Add ${person.name} to a team`}
			submit="Add to team"
			ready={team !== undefined}
			onClose={onClose}
			onSubmit={async () => {
				await api("teams.addMember", { team: chosen, person: person.id });
				return `Added ${person.name} to ${team?.name}.`;
			}}
		>
			<Select
				label="Team"
				value={chosen}
				onChange={setChosen}
				autoFocus
				options={[{ value: "", label: "Choose a team" }, ...teams.map(each => ({ value: each.id, label: each.name }))]}
				hint={<>{person.name} gets every project the team has.</>}
			/>
		</FormDialog>
	);
}
