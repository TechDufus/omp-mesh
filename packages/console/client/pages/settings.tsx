import type { Me, Settings } from "@omp-mesh/api";
import { useEffect, useId, useState } from "react";
import { Failed } from "../kit/states";
import { counted, type Facts } from "../app/effects";
import { useOpened } from "../app/opened";
import { useLoad } from "../app/query";
import { api, changed, explain, notify } from "../app/store";
import { Check, Confirm, PageHead, Read, Section } from "../app/ui";
import { GithubSettings } from "./github";

export function SettingsPage({ me }: { me: Me }) {
	const settings = useLoad("settings", () => api("settings.get", {}));
	return (
		<div className="page page-narrow">
			<PageHead title="Settings" about={me.rights === "owner" ? "Settings for the whole relay." : "Settings for the whole relay. Only an owner can change them."} />
			{me.rights === "owner" && <GithubSettings me={me} />}
			<Read from={settings} rows={3}>
				{state => <Form settings={state} owner={me.rights === "owner"} />}
			</Read>
			{me.rights === "owner" && <EndSessions />}
		</div>
	);
}

function EndSessions() {
	const [asking, setAsking] = useState(false);
	return (
		<Section title="Signed-in browsers">
			<p className="section-note">For when a browser or an account may be in the wrong hands. Your own browser stays signed in, and machines stay connected.</p>
			<div className="actions">
				<button type="button" className="btn btn-danger" onClick={() => setAsking(true)}>
					Sign everybody out
				</button>
			</div>
			{asking && (
				<Confirm
					title="Sign everybody out?"
					confirm="Sign everybody out"
					onClose={() => setAsking(false)}
					effects={async () => ["Every other browser, of every person, is signed out at once.", "Each signs in again when they next need the console. Machines stay connected."]}
					onConfirm={async () => {
						const { ended } = await api("sessions.endAll", {});
						return `Signed out ${counted(ended, "browser")}.`;
					}}
				/>
			)}
		</Section>
	);
}

/** Where passkeys work, which follows from the address: changing it leaves the old ones behind. */
function Passkeys() {
	const health = useLoad("settings-passkeys", () => api("health.get", {}));
	return (
		<Read from={health} rows={2}>
			{({ passkeys }) => (
				<>
					<dl className="facts">
						<dt>Passkeys work at</dt>
						<dd>{passkeys.origin ? <code>{passkeys.origin}</code> : <span className="muted">No address they work at</span>}</dd>
						<dt>Required</dt>
						<dd>{passkeys.required ? "For every owner and admin" : "No: this relay answers only on its own computer"}</dd>
					</dl>
					<p className="section-note">
						A passkey belongs to the name in the address. After a change of the public address, the ones made before cannot be used
						{passkeys.elsewhere > 0 ? ` (${passkeys.elsewhere} now)` : ""}: sign in with a one-time link and set up new ones.
					</p>
				</>
			)}
		</Read>
	);
}

const settingsFacts = (settings: Settings): Facts => ({
	"How numbers are collected": settings.metrics === "groups" ? "only sums of groups" : "per person",
	"A new project": settings.new_projects_hidden ? "visible only to its people" : "visible to everyone",
	"The time zone": settings.time_zone,
	"Update checks": settings.check_updates_locked ? "off (--no-update-check)" : settings.check_updates ? "on (daily)" : "off",
});

const useSettings = (settings: Settings) => useOpened(settings, () => api("settings.get", {}), settingsFacts);

function ChangeNumbers({ settings, metrics, onClose }: { settings: Settings; metrics: Settings["metrics"]; onClose: () => void }) {
	const { opened, renew } = useSettings(settings);
	return (
		<Confirm
			gives={metrics === "people"}
			title={metrics === "groups" ? "Collect only sums of groups?" : "Collect numbers per person?"}
			confirm={metrics === "groups" ? "Collect only sums" : "Collect per person"}
			onClose={onClose}
			ready={opened.metrics !== metrics}
			of={opened.version}
			renew={renew}
			effects={async () =>
				metrics === "groups"
					? [
							"Nothing more is collected per person, from anybody.",
							"Everything already recorded per person is folded into the sums of groups. This cannot be undone, not even by switching back.",
							"No page shows a person’s numbers any more.",
						]
					: [
							"From now on numbers are kept for each person, and every admin sees them.",
							"Nothing is filled in for the time only sums were kept.",
							"Tell the people first: in many places they have a right to know, and in some a works council has to agree.",
						]
			}
			onConfirm={async () => {
				await api("settings.update", { metrics, version: opened.version });
				return metrics === "groups" ? "Only sums of groups are collected now." : "Numbers are now collected per person.";
			}}
		/>
	);
}

function OpenNewProjects({ settings, onClose }: { settings: Settings; onClose: () => void }) {
	const { opened, renew } = useSettings(settings);
	return (
		<Confirm
			gives
			title="Show new projects to everyone?"
			confirm="Show them to everyone"
			onClose={onClose}
			ready={opened.new_projects_hidden}
			of={opened.version}
			renew={renew}
			effects={async () => ["Everyone on this relay will see the name and repositories of each new project. This does not grant access or let them message its members.", "No project that exists changes."]}
			onConfirm={async () => {
				await api("settings.update", { new_projects_hidden: false, version: opened.version });
				return "Saved.";
			}}
		/>
	);
}

const MODES = [
	{
		value: "people",
		label: "Per person",
		about: "Numbers are kept for each person, day and project. You and every admin see them; each person sees their own.",
	},
	{
		value: "groups",
		label: "Groups only",
		about: "Numbers are kept only as sums of teams, projects and the relay. Nothing is collected per person, and no page shows a person’s numbers.",
	},
] as const;

const TIMEZONES = Intl.supportedValuesOf("timeZone");

function Form({ settings, owner }: { settings: Settings; owner: boolean }) {
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [asking, setAsking] = useState<Settings["metrics"]>();
	const [opening, setOpening] = useState(false);
	const [zone, setZone] = useState(settings.time_zone);
	const zones = useId();
	useEffect(() => {
		setZone(settings.time_zone);
	}, [settings.time_zone]);

	const save = (change: { new_projects_hidden?: boolean; time_zone?: string; check_updates?: boolean }) => {
		setBusy(true);
		setProblem(undefined);
		api("settings.update", { ...change, version: settings.version }).then(
			() => {
				setBusy(false);
				changed();
				notify("Saved.");
			},
			(cause: unknown) => {
				setBusy(false);
				changed();
				setProblem(explain(cause));
			},
		);
	};

	return (
		<>
			{problem && <Failed message={problem} />}
			<Section title="New projects">
				<Check
					label="A new project is visible only to the people on it"
					hint="Whoever creates a project can still choose otherwise. This changes no project that already exists."
					checked={settings.new_projects_hidden}
					disabled={!owner || busy}
					// Opening what comes later to everyone is asked about first; closing it is not.
					onChange={hidden => (hidden ? save({ new_projects_hidden: true }) : setOpening(true))}
				/>
			</Section>
			<Section title="Numbers about people">
				<fieldset disabled={!owner}>
					<legend className="sr-only">How numbers are collected</legend>
					{MODES.map(mode => (
						<label key={mode.value} className="check">
							<input type="radio" name="metrics" checked={settings.metrics === mode.value} onChange={() => setAsking(mode.value)} />
							<span>
								{mode.label}
								<span className="check-hint">{mode.about}</span>
							</span>
						</label>
					))}
				</fieldset>
				<p className="section-note">
					Numbers are counts, never the text of anything. Before per-person numbers are used: in many places staff have to be told about them first, and in some a works council has to agree.
				</p>
			</Section>
			<Section title="Time zone">
				<form
					className="filters"
					onSubmit={event => {
						event.preventDefault();
						save({ time_zone: zone.trim() });
					}}
				>
					<div className="field">
						<label htmlFor={`${zones}-input`}>Days are counted in</label>
						<input id={`${zones}-input`} className="input" list={zones} value={zone} disabled={!owner} autoComplete="off" spellCheck={false} onChange={event => setZone(event.target.value)} />
						<datalist id={zones}>
							{TIMEZONES.map(name => (
								<option key={name} value={name} />
							))}
						</datalist>
					</div>
					{owner && (
						<button type="submit" className="btn" disabled={busy || zone.trim() === "" || zone.trim() === settings.time_zone}>
							Save time zone
						</button>
					)}
				</form>
				<p className="section-note">It decides which day a number belongs to, and so what “first and last activity” of a day means. Days already recorded stay as they are when you change it.</p>
			</Section>
			<Section title="Updates">
				<Check
					label="Check for newer omp-mesh releases automatically"
					hint={
						settings.check_updates_locked
							? "Turned off when the relay started (--no-update-check)."
							: "Checks GitHub Releases once a day for a newer version number. Sends no relay data and installs nothing on its own."
					}
					checked={settings.check_updates && !settings.check_updates_locked}
					disabled={!owner || busy || settings.check_updates_locked === true}
					onChange={check_updates => save({ check_updates })}
				/>
			</Section>
			<Section title="Address">
				<dl className="facts">
					<dt>Public address</dt>
					<dd>{settings.public_url ? <code>{settings.public_url}</code> : <span className="muted">Not set</span>}</dd>
				</dl>
				<p className="section-note">
					Set when the relay starts, with <code>omp-mesh-relay serve --public-url</code>. It cannot be changed here.
				</p>
				<Passkeys />
			</Section>
			{asking && <ChangeNumbers settings={settings} metrics={asking} onClose={() => setAsking(undefined)} />}
			{opening && <OpenNewProjects settings={settings} onClose={() => setOpening(false)} />}
		</>
	);
}
