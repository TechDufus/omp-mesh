// What several pages show the same way: a person's state and role, and lists of machines.
import type { Machine, Me, PersonRef, Project, Ref } from "@omp-mesh/api";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { Table, type Column } from "../kit/Table";
import { Status } from "../kit/states";
import { listed } from "../app/effects";
import { ago, day } from "../app/format";
import { Foreign } from "../app/github";
import { api } from "../app/store";
import { Check, Confirm } from "../app/ui";

export function PersonState({ person }: { person: { state: PersonRef["state"]; online?: boolean } }) {
	if (person.state === "removed") return <Status tone="off" mark="none">Removed</Status>;
	if (person.state === "suspended") return <Status tone="warn" mark="paused">Suspended</Status>;
	if (person.online === undefined) return <Status tone="off" mark="ok">Active</Status>;
	return person.online ? (
		<Status tone="ok" mark="on">Connected</Status>
	) : (
		<Status tone="off" mark="off">Not connected</Status>
	);
}

export function RoleTag({ role }: { role: PersonRef["role"] }) {
	if (role === "member") return null;
	return <span className="badge">{role === "owner" ? "Owner" : "Admin"}</span>;
}

export function PersonLink({ person }: { person: Ref }) {
	return <a href={`#/people/${person.id}`}>{person.name}</a>;
}

/** The GitHub username of somebody, where it is not their name here: what tells look-alike names apart. */
const otherLogin = (name: string, github: string | undefined) => (github && github.toLowerCase() !== name.toLowerCase() ? github : undefined);

/** Beside a name in a list. */
export function Login({ name, github }: { name: string; github: string | undefined }) {
	const login = otherLogin(name, github);
	return login ? (
		<span className="muted">
			{" "}
			<Foreign text={login} login />
		</span>
	) : null;
}

/** A name in a picker. */
export function choice(name: string, github: string | undefined): string {
	const login = otherLogin(name, github);
	return login ? `${name} (@${login})` : name;
}

export function ProjectLink({ project }: { project: Ref }) {
	return <a href={`#/projects/${project.id}`}>{project.name}</a>;
}

export function Visibility({ project }: { project: Project }) {
	const Icon = project.hidden ? EyeOff : Eye;
	return (
		<span className="named">
			<Icon size={14} aria-hidden />
			{project.hidden ? "Only its people" : "Everyone here"}
		</span>
	);
}

/** One repository per line, or several separated by spaces or commas. */
export const repositoryList = (value: string): string[] => value.split(/[\s,]+/).filter(Boolean);

/** Whether the signed-in person may change somebody: an owner or admin only an owner or they themselves may. */
export function mayTouch(me: Me, target: { id: string; role: PersonRef["role"] }): boolean {
	return me.rights === "owner" || target.role === "member" || target.id === me.id;
}

function machineState(machine: Machine) {
	if (machine.removed_at !== undefined) {
		return (
			<Status tone="off" mark="none">
				{machine.removed_why === "left" ? "Left" : machine.removed_why === "code_reused" ? "Removed: its code was used twice" : "Removed"}
			</Status>
		);
	}
	if (!machine.vouched) return <Status tone="warn" mark="wait">Waiting to be vouched for</Status>;
	if (machine.conversations.length > 0) return <Status tone="ok" mark="on">Connected</Status>;
	return <Status tone="off" mark="off">Not connected</Status>;
}

export function workText(conversations: Machine["conversations"]): string {
	if (conversations.length === 0) return "";
	const busy = conversations.filter(conversation => conversation.state === "busy").length;
	const issues = [...new Set(conversations.flatMap(conversation => (conversation.issue ? [`${conversation.issue.repo.split("/").pop()}#${conversation.issue.number}`] : [])))];
	const count = conversations.length === 1 ? "1 conversation" : `${conversations.length} conversations`;
	return [count, busy > 0 ? `${busy} working` : "", issues.length > 0 ? `on ${listed(issues)}` : ""].filter(Boolean).join(", ");
}

interface MachinesProps {
	machines: readonly Machine[];
	/** Show whose machine each is. */
	owners?: boolean;
	/** Removes one; absent for a viewer who may not. */
	remove?: (machine: Machine) => boolean;
	/** The machines are the viewer's own. */
	own?: boolean;
}

export function Machines({ machines, owners, remove, own }: MachinesProps) {
	const [leaving, setLeaving] = useState<Machine>();
	const columns: Column<Machine>[] = [
		{ key: "name", header: "Machine", cell: machine => machine.name, sort: machine => machine.name },
		...(owners ? [{ key: "person", header: "Person", cell: (machine: Machine) => <PersonLink person={machine.person} />, sort: (machine: Machine) => machine.person.name }] : []),
		{
			key: "state",
			header: "State",
			cell: machine => (
				<>
					{machineState(machine)}
					{!machine.vouched && machine.removed_at === undefined && <span className="cell-sub">Gets no messages until vouched for</span>}
				</>
			),
		},
		{
			key: "work",
			header: "Now",
			cell: machine => workText(machine.conversations) || (machine.last_seen_at === undefined ? <span className="muted">Never connected</span> : <span className="muted">Last seen {ago(machine.last_seen_at)}</span>),
		},
		{ key: "added", header: "Added", cell: machine => day(machine.created_at), sort: machine => machine.created_at },
		...(remove
			? [
					{
						key: "remove",
						header: "Actions",
						quiet: true,
						end: true,
						cell: (machine: Machine) =>
							machine.removed_at === undefined &&
							remove(machine) && (
								<button type="button" className="btn btn-small btn-danger" onClick={() => setLeaving(machine)}>
									Remove<span className="sr-only"> {machine.name}</span>
								</button>
							),
					},
				]
			: []),
	];
	return (
		<>
			<Table label="Machines" columns={columns} rows={machines} rowKey={machine => machine.id} />
			{leaving && <RemoveMachine machine={leaving} own={own} onClose={() => setLeaving(undefined)} />}
		</>
	);
}

function RemoveMachine({ machine, own, onClose }: { machine: Machine; own?: boolean; onClose: () => void }) {
	const [keep, setKeep] = useState(false);
	const whose = own ? "your" : `${machine.person.name}'s`;
	return (
		<Confirm
			title={`Remove ${machine.name}?`}
			confirm="Remove machine"
			onClose={onClose}
			effects={async () => [
				`${whose[0].toUpperCase()}${whose.slice(1)} machine ${machine.name} is disconnected at once and can never connect again with its key.`,
				"What it received in the last day is given back, to arrive on another machine.",
				`To use it again it has to join with a new code.`,
			]}
			onConfirm={async () => {
				const input = { machine: machine.id, ...(keep ? { keep_added: true } : {}) };
				const { removed, kept } = own ? await api("me.removeMachine", input) : await api("machines.remove", input);
				const names = removed.map(item => item.name);
				return `Removed ${listed(names.length > 0 ? names : [machine.name])}.${kept.length > 0 ? ` Kept ${listed(kept.map(item => item.name))}.` : ""}`;
			}}
		>
			<Check
				label="Keep machines that joined with a code from this one"
				hint="Otherwise they are removed too, since this machine vouched for them."
				checked={keep}
				onChange={setKeep}
			/>
		</Confirm>
	);
}
