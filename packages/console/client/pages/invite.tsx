// Inviting single GitHub accounts, and the invitations nobody has used yet.
import type { Invitation, Me, Person, Project, Team } from "@omp-mesh/api";
import { useState } from "react";
import { Dialog } from "../kit/Dialog";
import { type Column, Table } from "../kit/Table";
import { listed } from "../app/effects";
import { calendar, day } from "../app/format";
import { followable, Foreign } from "../app/github";
import { useLoad } from "../app/query";
import { api } from "../app/store";
import { Check, Confirm, Field, FormDialog, Read, Secret, Section, Select } from "../app/ui";

interface Found {
	login: string;
	account: number;
	name?: string;
	person?: { id: string; name: string };
}

/** Looks the account up, shows whom it names, and only then invites them. */
export function InviteDialog({ me, people, onClose }: { me: Me; people: readonly Person[]; onClose: () => void }) {
	const [login, setLogin] = useState("");
	const [found, setFound] = useState<Found>();
	const [projects, setProjects] = useState<readonly string[]>([]);
	const [teams, setTeams] = useState<readonly string[]>([]);
	const [ends, setEnds] = useState("");
	const [person, setPerson] = useState("");
	const [link, setLink] = useState<string>();
	// Made once per dialog: pressing twice invites once.
	const [id] = useState(() => crypto.randomUUID());
	const choices = useLoad("invite-choices", async () => {
		const [projectList, teamList] = await Promise.all([api("projects.list", {}), api("teams.list", {})]);
		return { projects: projectList.items.filter((project: Project) => !project.archived), teams: teamList.items };
	});
	const typed = login.trim().replace(/^@/, "");

	if (link !== undefined) {
		return (
			<Dialog title="Send them this link" onClose={onClose}>
				<div className="dialog-body">
					<p>
						<Foreign text={found?.login ?? typed} login /> is invited. They open this address and sign in with GitHub. The link by itself grants nothing.
					</p>
					<Secret label="Link to send" value={link} />
				</div>
				<div className="dialog-foot">
					<a className="btn" href={followable(link)}>
						Open it
					</a>
					<button type="button" className="btn btn-primary" onClick={onClose}>
						Done
					</button>
				</div>
			</Dialog>
		);
	}

	return (
		<FormDialog
			title="Invite a GitHub account"
			submit={found ? "Invite" : "Look up"}
			ready={typed !== ""}
			onClose={onClose}
			onSubmit={async () => {
				if (!found) {
					setFound(await api("invitations.lookup", { login: typed }));
					return null;
				}
				const made = await api("invitations.create", {
					id,
					login: found.login,
					account: found.account,
					...(projects.length > 0 ? { projects: [...projects] } : {}),
					...(teams.length > 0 ? { teams: [...teams] } : {}),
					...(ends ? { ends } : {}),
					...(person ? { person } : {}),
				});
				setLink(made.link);
				return null;
			}}
		>
			<Field
				label="GitHub username"
				value={login}
				onChange={value => {
					setLogin(value);
					setFound(undefined);
				}}
				autoFocus
				placeholder="alice"
				hint="The relay asks GitHub who that is, and remembers the account, not the name."
			/>
			{found && (
				<>
					<div className="found" role="status">
						<strong>
							<Foreign text={found.login} login />
						</strong>
						{found.name && <Foreign text={found.name} />}
						{found.person && <span>Already here as {found.person.name}: they get what you choose below.</span>}
					</div>
					{choices.data && (
						<>
							<fieldset>
								<legend>Projects</legend>
								{choices.data.projects.length === 0 && <p className="section-note">There is no project yet.</p>}
								{choices.data.projects.map(project => (
									<Check
										key={project.id}
										label={project.name}
										checked={projects.includes(project.id)}
										onChange={on => setProjects(on ? [...projects, project.id] : projects.filter(each => each !== project.id))}
									/>
								))}
							</fieldset>
							{choices.data.teams.length > 0 && (
								<fieldset>
									<legend>Teams</legend>
									{choices.data.teams.map((team: Team) => (
										<Check key={team.id} label={team.name} checked={teams.includes(team.id)} onChange={on => setTeams(on ? [...teams, team.id] : teams.filter(each => each !== team.id))} />
									))}
								</fieldset>
							)}
						</>
					)}
					<Field label="Access ends on (optional)" type="date" value={ends} onChange={setEnds} hint="On that day they are suspended; you can extend it." />
					{me.rights === "owner" && !found.person && (
						<Select
							label="Is this somebody added by hand?"
							value={person}
							onChange={setPerson}
							options={[{ value: "", label: "No, a new person" }, ...people.filter(each => each.state !== "removed" && !each.github).map(each => ({ value: each.id, label: each.name }))]}
						/>
					)}
				</>
			)}
		</FormDialog>
	);
}

export function Invitations() {
	const invitations = useLoad("invitations", () => api("invitations.list", {}), 15_000);
	const [withdrawing, setWithdrawing] = useState<Invitation>();
	const columns: Column<Invitation>[] = [
		{ key: "login", header: "Account", cell: item => <Foreign text={item.login} login />, sort: item => item.login.toLowerCase() },
		{
			key: "gives",
			header: "Gets",
			cell: item => listed([...item.projects.map(project => project.name), ...item.teams.map(team => `team ${team.name}`)]) || <span className="muted">Nothing yet</span>,
		},
		{ key: "ends", header: "Ends", cell: item => (item.ends ? calendar(item.ends, true) : <span className="muted">No end</span>), sort: item => item.ends ?? "9999" },
		{ key: "by", header: "Invited", end: true, cell: item => `by ${item.by}, ${day(item.at)}`, sort: item => item.at },
		{
			key: "withdraw",
			header: "Actions",
			quiet: true,
			end: true,
			cell: item => (
				<button type="button" className="btn btn-small btn-danger" onClick={() => setWithdrawing(item)}>
					Withdraw<span className="sr-only"> the invitation of {item.login}</span>
				</button>
			),
		},
	];
	return (
		<Read from={invitations} rows={2}>
			{({ items }) =>
				items.length === 0 ? null : (
					<Section title="Open invitations" count={items.length} note="Invited, and not yet signed in.">
						<Table label="Open invitations" columns={columns} rows={items} rowKey={item => item.id} initialSort="login" />
						{withdrawing && (
							<Confirm
								title={`Withdraw the invitation of ${withdrawing.login}?`}
								confirm="Withdraw"
								onClose={() => setWithdrawing(undefined)}
								effects={async () => [`${withdrawing.login} can no longer sign in with this invitation.`, "Nothing of theirs is deleted; you can invite them again."]}
								onConfirm={async () => {
									await api("invitations.withdraw", { invitation: withdrawing.id });
									return `Withdrew the invitation of ${withdrawing.login}.`;
								}}
							/>
						)}
					</Section>
				)
			}
		</Read>
	);
}
