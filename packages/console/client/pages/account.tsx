// A person's GitHub account and why it lets them in, and the browsers somebody is signed in with.
import type { BrowserSession, GithubAccount, Me, PersonDetail } from "@omp-mesh/api";
import { useState } from "react";
import { Empty, Loading, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { counted } from "../app/effects";
import { calendar, day, moment } from "../app/format";
import { Foreign, GithubButton } from "../app/github";
import { useLoad } from "../app/query";
import { usePerson } from "../app/opened";
import { api } from "../app/store";
import { Confirm, Field, FormDialog, Read, Section } from "../app/ui";

/** The account, and each reason it opens the door. */
function AccountFacts({ account }: { account: GithubAccount }) {
	const { invitation } = account;
	return (
		<dl className="facts">
			<dt>GitHub account</dt>
			<dd>
				<Foreign text={account.login} login />, linked {day(account.linked_at)}
			</dd>
			<dt>GitHub’s number for it</dt>
			<dd className="mono">{account.account}</dd>
			{account.organization !== undefined && (
				<>
					<dt>Organization</dt>
					<dd>{account.organization ? "A member" : "No longer a member"}</dd>
				</>
			)}
			{invitation && (
				<>
					<dt>Invitation</dt>
					<dd>
						Invited{invitation.by && ` by ${invitation.by}`}
						{invitation.at !== undefined && ` on ${day(invitation.at)}`}. {invitation.ends ? `Ends ${calendar(invitation.ends, true)}.` : "No end date."}
					</dd>
				</>
			)}
		</dl>
	);
}

/** On a person's page. `may`: the viewer can change this person. */
export function PersonGithub({ person, me, may }: { person: PersonDetail; me: Me; may: boolean }) {
	const [asking, setAsking] = useState<"link" | "unlink" | "ends">();
	const close = () => setAsking(undefined);
	const account = person.github;
	const owner = me.rights === "owner" && person.state !== "removed";
	return (
		<Section
			title="Sign-in"
			actions={
				<>
					{account?.invitation && may && (
						<button type="button" className="btn btn-small" onClick={() => setAsking("ends")}>
							Change end date
						</button>
					)}
					{account && owner && (
						<button type="button" className="btn btn-small btn-danger" onClick={() => setAsking("unlink")}>
							Unlink
						</button>
					)}
					{!account && owner && (
						<button type="button" className="btn btn-small" onClick={() => setAsking("link")}>
							Link a GitHub account
						</button>
					)}
				</>
			}
		>
			{account ? <AccountFacts account={account} /> : <p className="section-note">No GitHub account is linked, so {person.name} cannot sign in with GitHub.</p>}
			{asking === "link" && <LinkAccount person={person} onClose={close} />}
			{asking === "ends" && <EndDate person={person} onClose={close} />}
			{asking === "unlink" && account && <Unlink person={person} login={account.login} onClose={close} />}
		</Section>
	);
}

function Unlink({ person, login, onClose }: { person: PersonDetail; login: string; onClose: () => void }) {
	const { opened, renew } = usePerson(person);
	return (
		<Confirm
			title={`Unlink @${login} from ${opened.name}?`}
			confirm="Unlink"
			onClose={onClose}
			ready={opened.github?.login === login}
			of={opened.version}
			renew={renew}
			effects={async () => [
				`${opened.name} is signed out, and cannot sign in with GitHub until an account is linked again.`,
				"They are no longer compared with the organization.",
				"Their projects, teams and machines stay as they are.",
			]}
			onConfirm={async () => {
				await api("people.unlinkGithub", { person: opened.id, version: opened.version });
				return `Unlinked the GitHub account of ${opened.name}.`;
			}}
		/>
	);
}

function LinkAccount({ person, onClose }: { person: PersonDetail; onClose: () => void }) {
	const { opened, renew } = usePerson(person);
	const [login, setLogin] = useState("");
	const [found, setFound] = useState<{ login: string; account: number; name?: string; person?: { name: string } }>();
	const typed = login.trim().replace(/^@/, "");
	return (
		<FormDialog
			title={`Link a GitHub account to ${opened.name}`}
			submit={found ? "Link" : "Look up"}
			ready={typed !== "" && !found?.person && !opened.github}
			onClose={onClose}
			renew={renew}
			onSubmit={async () => {
				if (!found) {
					setFound(await api("invitations.lookup", { login: typed }));
					return null;
				}
				// The account that was looked up, not whoever holds the username by now.
				await api("people.linkGithub", { person: opened.id, login: found.login, account: found.account, version: opened.version });
				return `Linked @${found.login} to ${opened.name}.`;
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
				hint={`Whoever holds that account signs in as ${person.name}. Be sure it is them.`}
			/>
			{found && (
				<div className="found" role="status">
					<strong>
						<Foreign text={found.login} login />
					</strong>
					{found.name && <Foreign text={found.name} />}
					{found.person && <span>Already linked to {found.person.name}.</span>}
				</div>
			)}
		</FormDialog>
	);
}

function EndDate({ person, onClose }: { person: PersonDetail; onClose: () => void }) {
	const { opened, renew } = usePerson(person);
	const [date, setDate] = useState(person.github?.invitation?.ends ?? "");
	return (
		<FormDialog
			title={`When ${opened.name}’s invitation ends`}
			submit="Save"
			ready={date !== (opened.github?.invitation?.ends ?? "")}
			onClose={onClose}
			renew={renew}
			onSubmit={async () => {
				await api("people.setInvitationEnd", { person: opened.id, version: opened.version, ...(date ? { ends: date } : {}) });
				return date ? `The invitation of ${opened.name} ends ${calendar(date, true)}.` : `The invitation of ${opened.name} has no end now.`;
			}}
		>
			<Field label="Access ends on" type="date" value={date} onChange={setDate} autoFocus hint="On that day they are suspended. Leave it empty for no end." />
		</FormDialog>
	);
}

/** On My mesh. */
export function MyGithub({ me }: { me: Me }) {
	const options = useLoad("session-options", () => api("session.options", {}));
	// Only the relay's answer says whether there is anything to show here. What is below waits for it.
	if (!me.github && !options.data && !options.error) return <Loading rows={2} />;
	if (!me.github && !options.data?.github) return null;
	return (
		<Section title="Sign-in">
			{me.github ? (
				<AccountFacts account={me.github} />
			) : (
				<>
					<p>Link your GitHub account, and you sign in with it from then on.</p>
					<div className="actions">
						<GithubButton start={() => api("me.linkGithub", { back: "#/me" })}>Link your GitHub account</GithubButton>
					</div>
				</>
			)}
		</Section>
	);
}

export function MySessions() {
	const sessions = useLoad("sessions", () => api("me.sessions", {}), 30_000);
	const [asking, setAsking] = useState<BrowserSession | "others">();
	const close = () => setAsking(undefined);
	const columns: Column<BrowserSession>[] = [
		{
			key: "browser",
			header: "Browser",
			cell: item => (
				<>
					{item.browser} {item.current && <Status tone="ok" mark="ok">This one</Status>}
				</>
			),
		},
		{ key: "via", header: "Signed in with", cell: item => (item.via === "github" ? "GitHub" : "A one-time link") },
		{ key: "created", header: "Since", cell: item => moment(item.created_at), sort: item => item.created_at },
		{ key: "seen", header: "Last used", cell: item => moment(item.seen_at), sort: item => item.seen_at },
		{
			key: "end",
			header: "Actions",
			quiet: true,
			end: true,
			cell: item =>
				item.current ? null : (
					<button type="button" className="btn btn-small btn-danger" onClick={() => setAsking(item)}>
						Sign out<span className="sr-only"> {item.browser}, used {moment(item.seen_at)}</span>
					</button>
				),
		},
	];
	return (
		<Read from={sessions} rows={2}>
			{({ items }) => (
				<Section
					title="Where you are signed in"
					count={items.length}
					actions={
						items.some(item => !item.current) && (
							<button type="button" className="btn btn-small btn-danger" onClick={() => setAsking("others")}>
								Sign out all the others
							</button>
						)
					}
				>
					{items.length === 0 ? (
						<Empty title="Nowhere" />
					) : (
						<Table label="Browsers you are signed in with" columns={columns} rows={items} rowKey={item => item.id} initialSort="seen" />
					)}
					{asking && (
						<Confirm
							title={asking === "others" ? "Sign out all other browsers?" : `Sign out ${asking.browser}?`}
							confirm="Sign out"
							onClose={close}
							effects={async () => [asking === "others" ? "Every browser but this one is signed out at once." : "That browser is signed out at once.", "Your machines stay connected."]}
							onConfirm={async () => {
								if (asking !== "others") {
									await api("me.endSession", { session: asking.id });
									return "Signed it out.";
								}
								const { ended } = await api("me.endOtherSessions", {});
								return `Signed out ${counted(ended, "browser")}.`;
							}}
						/>
					)}
				</Section>
			)}
		</Read>
	);
}
