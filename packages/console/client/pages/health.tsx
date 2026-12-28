import type { Health, Me } from "@omp-mesh/api";
import { useState } from "react";
import { Banner, Empty, Failed } from "../kit/states";
import { counted } from "../app/effects";
import { duration, moment, size } from "../app/format";
import { useLoad } from "../app/query";
import { api, changed, explain, notify } from "../app/store";
import { Figures, PageHead, Read, Section } from "../app/ui";

const RELEASE_TAG_BASE = "https://github.com/TechDufus/omp-mesh/releases/tag/v";

function updateHint(update: Health["update"]): string | undefined {
	if (!update.available || !update.latest) return undefined;
	if (update.install === "container") return `Pull ghcr.io/techdufus/omp-mesh-relay:v${update.latest} or rebuild the image from v${update.latest}.`;
	if (update.install === "readonly") return "Update the binary on the relay’s machine and restart the service.";
	return "Back up first, then update from the release tag and restart the relay.";
}

function Updates({ state }: { state: Health }) {
	const [checking, setChecking] = useState(false);
	const [problem, setProblem] = useState<string>();
	const { update } = state;
	const check = () => {
		setChecking(true);
		setProblem(undefined);
		api("health.checkUpdate", {}).then(
			next => {
				setChecking(false);
				changed();
				if (next.update.problem) setProblem(next.update.problem);
				else notify(next.update.available && next.update.latest ? `omp-mesh ${next.update.latest} is available.` : `Up to date (${next.version}).`);
			},
			(cause: unknown) => {
				setChecking(false);
				setProblem(explain(cause));
			},
		);
	};
	const hint = updateHint(update);
	return (
		<Section
			title="Updates"
			actions={
				!update.forced_off && (
					<button type="button" className="btn" onClick={check} disabled={checking}>
						{checking ? "Checking…" : "Check now"}
					</button>
				)
			}
			note={update.forced_off ? "Update checks are turned off with --no-update-check." : undefined}
		>
			{problem && <Failed message={problem} />}
			<dl className="facts">
				<dt>Status</dt>
				<dd>
					{update.available && update.latest ? (
						<>
							omp-mesh {update.latest} is available.{" "}
							<a href={`${RELEASE_TAG_BASE}${update.latest}`} target="_blank" rel="noreferrer">
								Release notes
							</a>
						</>
					) : update.latest ? (
						`Up to date (latest release ${update.latest})`
					) : update.forced_off ? (
						"Disabled"
					) : (
						"Not checked yet"
					)}
				</dd>
				<dt>Automatic checks</dt>
				<dd>{update.forced_off ? "Off (--no-update-check)" : update.enabled ? "On (daily)" : "Off (see Settings)"}</dd>
				{update.checked_at !== undefined && (
					<>
						<dt>Last checked</dt>
						<dd>{moment(update.checked_at)}</dd>
					</>
				)}
				{update.problem && (
					<>
						<dt>Last error</dt>
						<dd>{update.problem}</dd>
					</>
				)}
			</dl>
			{hint && <p className="section-note">{hint}</p>}
		</Section>
	);
}

export function HealthPage({ me }: { me: Me }) {
	const health = useLoad("health", () => api("health.get", {}), 5000);
	return (
		<div className="page page-narrow">
			<PageHead title="Health" about="The state of the relay itself." />
			<Read from={health} rows={8}>
				{state => (
					<>
						{state.proxy && (
							<Banner tone="bad">
								The proxy in front of the relay does not pass requests on as it must, and {counted(state.proxy.refused, "request was", "requests were")} refused since the relay started. The latest,{" "}
								{moment(state.proxy.at)}: {state.proxy.problem}
							</Banner>
						)}
						<Figures
							items={[
								{ label: "Running for", value: duration(Math.max(0, Math.round((state.now - state.started_at) / 1000))), hint: <span>since {moment(state.started_at)}</span> },
								{ label: "Database size", value: size(state.database_bytes) },
								{
									label: "Messages under way",
									value: state.deliveries.open,
									hint: (state.deliveries.held > 0 || state.deliveries.oldest_open_s !== undefined) && (
										<span>
											{state.deliveries.held > 0 && `${state.deliveries.held} of them held`}
											{state.deliveries.held > 0 && state.deliveries.oldest_open_s !== undefined && "; "}
											{state.deliveries.oldest_open_s !== undefined && `the oldest for ${duration(state.deliveries.oldest_open_s)}`}
										</span>
									),
								},
								{ label: "Not delivered, last 24 h", value: state.deliveries.failed_24h },
							]}
						/>
						<Section title="Now">
							<dl className="facts">
								<dt>Version</dt>
								<dd>
									{state.version}
									{state.revision && <span className="muted"> ({state.revision})</span>}
								</dd>
								<dt>Public address</dt>
								<dd>{state.public_url ?? <span className="muted">Not set</span>}</dd>
								<dt>Connected</dt>
								<dd>
									{counted(state.connected.people, "person", "people")} on {counted(state.connected.machines, "machine")}, {counted(state.connected.conversations, "conversation")}
								</dd>
								<dt>Machines</dt>
								<dd>
									{counted(state.machines.active, "machine")}
									{state.machines.unvouched > 0 && `, ${state.machines.unvouched} waiting to be vouched for`}
								</dd>
							</dl>
						</Section>
						<Updates state={state} />
						{me.rights === "owner" ? (
							<Backups />
						) : (
							<Section title="Backups">
								<p>{state.backup ? `The last one is from ${moment(state.backup.at)}.` : "None has been made from the console."} Only an owner can make one.</p>
							</Section>
						)}
					</>
				)}
			</Read>
		</div>
	);
}

function Backups() {
	const backups = useLoad("backups", () => api("backups.list", {}));
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const make = () => {
		setBusy(true);
		setProblem(undefined);
		api("backups.create", {}).then(
			backup => {
				setBusy(false);
				changed();
				notify(`Backup ${backup.name} written.`);
			},
			(cause: unknown) => {
				setBusy(false);
				setProblem(explain(cause));
			},
		);
	};
	return (
		<Section
			title="Backups"
			actions={
				<button type="button" className="btn" onClick={make} disabled={busy}>
					{busy ? "Writing…" : "Back up now"}
				</button>
			}
			note="A backup is written on the relay’s machine, without message text or sessions. It cannot be downloaded here: copy it from that machine."
		>
			{problem && <Failed message={problem} />}
			<Read from={backups} rows={2}>
				{({ items }) =>
					items.length === 0 ? (
						<Empty title="No backup yet">Press Back up now to make the first one.</Empty>
					) : (
						<ul className="row-list">
							{items.map(backup => (
								<li key={backup.name}>
									<code className="row-main">{backup.name}</code>
									<span className="muted">
										{moment(backup.at)}, {size(backup.bytes)}
									</span>
								</li>
							))}
						</ul>
					)
				}
			</Read>
		</Section>
	);
}
