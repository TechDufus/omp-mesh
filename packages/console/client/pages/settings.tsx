import type { Me, Settings } from "@omp-mesh/api";
import { useState } from "react";
import { Failed } from "../kit/states";
import { useLoad } from "../app/query";
import { api, changed, explain, notify } from "../app/store";
import { Check, PageHead, Read, Section } from "../app/ui";

export function SettingsPage({ me }: { me: Me }) {
	const settings = useLoad("settings", () => api("settings.get", {}));
	return (
		<div className="page page-narrow">
			<PageHead title="Settings" about={me.role === "owner" ? "Settings for the whole relay." : "Settings for the whole relay. Only an owner can change them."} />
			<Read from={settings} rows={3}>
				{state => <Form settings={state} owner={me.role === "owner"} />}
			</Read>
		</div>
	);
}

function Form({ settings, owner }: { settings: Settings; owner: boolean }) {
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const save = (hidden: boolean) => {
		setBusy(true);
		setProblem(undefined);
		api("settings.update", { new_projects_hidden: hidden, version: settings.version }).then(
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
			<Section title="New projects">
				{problem && <Failed message={problem} />}
				<Check
					label="A new project is visible only to the people on it"
					hint="Whoever creates a project can still choose otherwise. This changes no project that already exists."
					checked={settings.new_projects_hidden}
					disabled={!owner || busy}
					onChange={save}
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
			</Section>
		</>
	);
}
