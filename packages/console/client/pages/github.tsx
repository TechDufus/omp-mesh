// Settings, owners only: whether people sign in with GitHub, who may, how the last comparison went.
import { type GithubState, type Me, WAYS_IN, type WayIn } from "@omp-mesh/api";
import { useRef, useState } from "react";
import { Banner, Failed } from "../kit/states";
import { differences, type Facts, listed } from "../app/effects";
import { moment } from "../app/format";
import { back, followable, GithubButton } from "../app/github";
import { useLoad } from "../app/query";
import { api, changed, explain, notify } from "../app/store";
import { Confirm, Field, FormDialog, Read, Section } from "../app/ui";
import { choice } from "./parts";

const WHO: Record<WayIn, { label: string; about: string }> = {
	invited: { label: "People I invite", about: "Single GitHub accounts you invite by username, each with the projects you give them." },
	organization: { label: "Members of an organization", about: "Every active member of one GitHub organization." },
	both: { label: "Both", about: "Members of the organization, and accounts you invite from outside it." },
};

/** Why an app for invited accounts has to be public, and what public does not mean. */
const PUBLIC_WHY =
	"Invited accounts need a public app: GitHub lets only the owning organization’s members use a private one. Public only means people may press the button: whoever is neither invited nor a member is refused, and leaves nothing but a limited audit entry.";

export function GithubSettings({ me }: { me: Me }) {
	const state = useLoad("github", () => api("github.get", {}), 15_000);
	return (
		<Section title="Sign-in with GitHub">
			<Read from={state} rows={3}>
				{found => (found.app ? <On state={found} app={found.app} me={me} /> : <SetUp state={found} />)}
			</Read>
		</Section>
	);
}

/** The question set-up asks first, and the organization when it is asked for. */
function Who({ who, organization, onWho, onOrganization }: { who: WayIn; organization: string; onWho: (who: WayIn) => void; onOrganization: (name: string) => void }) {
	return (
		<>
			<fieldset>
				<legend>Who may sign in?</legend>
				{WAYS_IN.map(way => (
					<label key={way} className="check">
						<input type="radio" name="who" checked={who === way} onChange={() => onWho(way)} />
						<span>
							{WHO[way].label}
							<span className="check-hint">{WHO[way].about}</span>
						</span>
					</label>
				))}
			</fieldset>
			{who !== "invited" && <Field label="Organization on GitHub" value={organization} onChange={onOrganization} placeholder="acme" hint="Its name as in github.com/acme." />}
			{who !== "organization" && <p className="section-note">{PUBLIC_WHY}</p>}
		</>
	);
}

function SetUp({ state }: { state: GithubState }) {
	const [who, setWho] = useState<WayIn>("invited");
	const [organization, setOrganization] = useState("");
	const [byHand, setByHand] = useState(false);
	const named = organization.trim();
	const ready = who === "invited" || named !== "";
	const chosen = who === "invited" ? { who } : { who, organization: named };
	return (
		<div className="stack" data-keep={organization ? "" : undefined}>
			<p>
				Off: nobody signs in with GitHub yet. Setting it up registers an app on <span className="mono">{state.server.replace(/^https?:\/\//, "")}</span>{" "}
				{who === "invited" ? "under your own account, with no permission and nothing to install" : "under the organization, allowed only to read who its members are"}.
			</p>
			<Who who={who} organization={organization} onWho={setWho} onOrganization={setOrganization} />
			<div className="actions">
				<GithubButton className="btn btn-primary" disabled={!ready} start={() => api("github.setup", { ...chosen, back: "#/settings" })}>
					Set up on GitHub
				</GithubButton>
				<button type="button" className="btn" aria-expanded={byHand} onClick={() => setByHand(!byHand)}>
					Use an app that exists already
				</button>
			</div>
			{byHand && <ByHand state={state} chosen={chosen} ready={ready} />}
		</div>
	);
}

function ByHand({ state, chosen, ready }: { state: GithubState; chosen: { who: WayIn; organization?: string }; ready: boolean }) {
	const [id, setId] = useState("");
	const [secret, setSecret] = useState("");
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	return (
		<form
			className="stack"
			data-keep
			onSubmit={event => {
				event.preventDefault();
				setBusy(true);
				setProblem(undefined);
				api("github.configure", { ...chosen, client_id: id.trim(), client_secret: secret.trim(), private_key: key }).then(
					() => {
						setBusy(false);
						changed();
						notify("Sign-in with GitHub is on.");
					},
					(cause: unknown) => {
						setBusy(false);
						setProblem(explain(cause));
					},
				);
			}}
		>
			<p className="section-note">
				The app needs {listed(state.callbacks)} as callback {state.callbacks.length === 1 ? "URL" : "URLs"}. Its secrets are stored on the relay’s machine and never shown again.
			</p>
			<Field label="Client ID" value={id} onChange={setId} />
			<Field label="Client secret" type="password" value={secret} onChange={setSecret} />
			<Field label="Private key" value={key} onChange={setKey} lines={4} placeholder="-----BEGIN RSA PRIVATE KEY-----" />
			{problem && <Failed message={problem} />}
			<div className="actions">
				<button type="submit" className="btn" disabled={busy || !ready || !id || !secret || !key}>
					{busy ? "Saving…" : "Use this app"}
				</button>
			</div>
		</form>
	);
}

const appFacts = (app: NonNullable<GithubState["app"]>): Facts => ({
	"Who may sign in": WHO[app.who].label,
	"The organization": app.organization ?? "none",
});

function On({ state, app, me }: { state: GithubState; app: NonNullable<GithubState["app"]>; me: Me }) {
	const [asking, setAsking] = useState<"change" | "off" | "suspend">();
	const [checking, setChecking] = useState(false);
	const close = () => setAsking(undefined);
	const check = () => {
		setChecking(true);
		api("github.check", {}).then(
			() => {
				setChecking(false);
				changed();
				notify("Compared with the organization.");
			},
			(cause: unknown) => {
				setChecking(false);
				notify(explain(cause));
			},
		);
	};
	const invites = app.who !== "organization";
	const held = listed(state.held_back.map(item => item.person.name));
	return (
		<>
			<dl className="facts">
				<dt>Who may sign in</dt>
				<dd>{WHO[app.who].label}</dd>
				{app.organization && (
					<>
						<dt>Organization</dt>
						<dd>{app.organization}</dd>
					</>
				)}
				<dt>App</dt>
				<dd>
					<a href={followable(app.url)}>{app.slug}</a> · <a href={followable(app.settings_url)}>edit it on GitHub</a>
				</dd>
				<dt>Linked accounts</dt>
				<dd>{state.linked}</dd>
				{app.organization && (
					<>
						<dt>Last compared</dt>
						<dd>
							{state.checked_at === undefined ? <span className="muted">Not yet</span> : moment(state.checked_at)}
							{state.ok_at !== undefined && state.ok_at !== state.checked_at && `; GitHub last answered all of it ${moment(state.ok_at)}`}
						</dd>
					</>
				)}
			</dl>
			{invites && app.public === false && (
				<Banner tone="warn">
					The app is private, so only members of its owner can use it: invited accounts cannot sign in. Make it public under “Advanced” on <a href={followable(app.settings_url)}>GitHub</a>.
				</Banner>
			)}
			{invites && app.public === undefined && <p className="section-note">{PUBLIC_WHY} Check that it is public under “Advanced” on GitHub.</p>}
			{app.organization && !app.installed && (
				<Banner
					tone="warn"
					action={
						<a className="btn btn-small" href={followable(app.install_url)}>
							Install on {app.organization}
						</a>
					}
				>
					Install the app on {app.organization}, then press “Check now”.
				</Banner>
			)}
			{/* What went wrong names whoever is held back, so it is said once, with the button for them. */}
			{(state.problem !== undefined || state.held_back.length > 0) && (
				<Banner
					tone="warn"
					action={
						state.held_back.length > 0 && (
							<button type="button" className="btn btn-small btn-danger" onClick={() => setAsking("suspend")}>
								Suspend them
							</button>
						)
					}
				>
					{state.problem ?? `Not suspended yet: ${held}.`}
				</Banner>
			)}
			{state.waiting && <Banner tone="bad">New connections of people who sign in with GitHub wait until it has answered again.</Banner>}
			<div className="actions">
				<GithubButton start={() => (me.github ? api("session.github", { back: "#/settings" }) : api("me.linkGithub", { back: back() }))}>Test it</GithubButton>
				{app.organization && (
					<button type="button" className="btn" onClick={check} disabled={checking}>
						{checking ? "Checking…" : "Check now"}
					</button>
				)}
				<button type="button" className="btn" onClick={() => setAsking("change")}>
					Change who may sign in
				</button>
				<button type="button" className="btn btn-danger" onClick={() => setAsking("off")}>
					Turn off
				</button>
			</div>
			<p className="section-note">{me.github ? "“Test it” signs you in with GitHub and brings you back here." : "“Test it” links your own GitHub account first, so that signing in finds you and does not make a second person."}</p>
			{asking === "change" && <ChangeWho app={app} onClose={close} />}
			{asking === "off" && (
				<Confirm
					title="Turn off sign-in with GitHub?"
					confirm="Turn off"
					onClose={close}
					effects={async () => [
						"Nobody can sign in with GitHub any more, and the app’s secrets are forgotten.",
						"Who is linked to which GitHub account is kept, for when it is set up again.",
						"The one-time link from the relay’s command line still works.",
						...(app.organization ? ["The hourly comparison with the organization stops."] : []),
					]}
					onConfirm={async () => {
						await api("github.disconnect", {});
						return "Sign-in with GitHub is off.";
					}}
				/>
			)}
			{asking === "suspend" && <SuspendHeld onClose={close} />}
		</>
	);
}

/** The people named are the ones suspended: whoever joins the list later is asked about again. */
function SuspendHeld({ onClose }: { onClose: () => void }) {
	const named = useRef<string[]>([]);
	return (
		<Confirm
			title="Suspend the people held back?"
			confirm="Suspend"
			onClose={onClose}
			effects={async () => {
				const { held_back } = await api("github.get", {});
				named.current = held_back.map(item => item.person.id);
				if (held_back.length === 0) return ["Nobody is held back any more."];
				return [
					`${listed(held_back.map(item => choice(item.person.name, item.github)).toSorted())} ${held_back.length === 1 ? "is" : "are"} suspended.`,
					"They are signed out and their machines disconnected at once, and messages they sent that nobody has read are withdrawn.",
					"Each comes back by themselves if GitHub says they are in the organization again.",
				];
			}}
			onConfirm={async () => {
				const after = await api("github.check", { allow: named.current });
				// The relay never suspends the only owner, whatever is allowed.
				return after.held_back.length === 0 ? "Suspended." : (after.problem ?? "Not everybody was suspended.");
			}}
		/>
	);
}

function ChangeWho({ app, onClose }: { app: NonNullable<GithubState["app"]>; onClose: () => void }) {
	const [opened, setOpened] = useState(app);
	const [who, setWho] = useState<WayIn>(app.who);
	const [organization, setOrganization] = useState(app.organization ?? "");
	const named = organization.trim();
	return (
		<FormDialog
			title="Who may sign in"
			submit="Change"
			ready={(who === "invited" || named !== "") && (who !== opened.who || (who !== "invited" && named !== opened.organization))}
			onClose={onClose}
			onSubmit={async () => {
				// The relay keeps no version of this, so it is read again here.
				const now = (await api("github.get", {})).app;
				if (now && (now.who !== opened.who || now.organization !== opened.organization)) {
					setOpened(now);
					return { moved: differences(appFacts(opened), appFacts(now)) };
				}
				await api("github.update", who === "invited" ? { who } : { who, organization: named });
				return "Saved.";
			}}
		>
			<Who who={who} organization={organization} onWho={setWho} onOrganization={setOrganization} />
			<p className="section-note">Refused while somebody would lose their only way in, or an invitation would be left open.</p>
		</FormDialog>
	);
}
