import type { Me } from "@omp-mesh/api";
import { MonitorSmartphone } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../kit/Dialog";
import { Segmented } from "../kit/Segmented";
import { Empty, Failed } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { type Access } from "../app/effects";
import { moment } from "../app/format";
import { usePaged } from "../app/paged";
import { useLoad } from "../app/query";
import { api, changed, explain, useStore } from "../app/store";
import { Check, PageHead, Read, Reasons, Section, Secret } from "../app/ui";
import { MyGithub, MySessions } from "./account";
import { Deliveries } from "./deliveries";
import { MyPasskeys } from "./passkeys";
import { FullReport, useReport, Withheld } from "./numbers";
import { Machines, ProjectLink, RoleTag } from "./parts";

const columns = (history: boolean): Column<Access>[] => [
	{ key: "project", header: "Project", cell: item => <ProjectLink project={item.project} />, sort: item => item.project.name },
	{ key: "why", header: "Why", cell: item => <Reasons reasons={item.reasons} history={history} /> },
];

/** The same numbers about you that an admin sees, and what they are made of. */
function Recorded() {
	const days = useStore("days");
	const report = useReport({ kind: "me" }, days);
	return (
		<>
			<Section title="Everything recorded about you">
				<dl className="facts">
					<dt>Recorded</dt>
					<dd>Counts only, per day and project: when you typed or worked, runs and prompts, models, tokens and estimated cost, tool calls by kind, messages and with whom, what was held or refused, and your machines’ versions.</dd>
					<dt>Never recorded</dt>
					<dd>The text of a prompt, message, file, command, branch or title.</dd>
					<dt>Who sees it</dt>
					<dd>You, and the admins of this relay, the same numbers. More is not better.</dd>
					<dt>How long</dt>
					<dd>By day for 13 months, then by month for 3 years. Deleted 90 days after you leave, or at once by an owner.</dd>
				</dl>
			</Section>
			<Read from={report} rows={4}>
				{data => (data === null ? <Withheld /> : <FullReport scope={{ kind: "me" }} report={data} />)}
			</Read>
		</>
	);
}

const MY_DELIVERY_STATES = [
	{ value: "open", label: "Under way" },
	{ value: "failed", label: "Failed" },
	{ value: "all", label: "All recent" },
] as const;

/** Messages to and from your agents, newest first, never the text. */
function MyMessages({ me }: { me: Me }) {
	const [view, setView] = useState<"open" | "failed" | "all">("open");
	const messages = usePaged(
		`me:messages:${view}`,
		(before?: string) => api("me.deliveries", { ...(view === "all" ? {} : { state: view }), limit: 100, ...(before !== undefined ? { before } : {}) }),
		delivery => delivery.id,
		5000,
	);
	return (
		<Section
			title={view === "open" ? "My messages under way" : view === "failed" ? "Failed messages" : "Recent messages"}
			note="Newest first, never the text"
			actions={<Segmented label="Message filter" options={MY_DELIVERY_STATES} value={view} onChange={v => setView(v as "open" | "failed" | "all")} />}
		>
			<Read from={messages} rows={2}>
				{({ items, next }) =>
					items.length === 0 ? (
						<Empty title={view === "open" ? "Nothing of yours is under way" : view === "failed" ? "No failed messages" : "No recent messages"} />
					) : (
						<>
							<Deliveries me={me} label={view === "open" ? "My messages under way" : "My messages"} rows={items} />
							{messages.problem && <Failed message={messages.problem} />}
							{next !== undefined && (
								<div className="actions">
									<button type="button" className="btn" onClick={messages.older} aria-disabled={messages.busy || undefined}>
										Show older messages
									</button>
								</div>
							)}
						</>
					)
				}
			</Read>
		</Section>
	);
}

export function MePage({ me }: { me: Me }) {
	const mine = useLoad(
		"me",
		async () => {
			const [access, machines] = await Promise.all([api("me.access", {}), api("me.machines", {})]);
			return { access: access.items, machines: machines.items, first: machines.first };
		},
		5000,
	);
	const [code, setCode] = useState<{ code?: string; expires_at: number }>();
	const [problem, setProblem] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [history, setHistory] = useState(false);
	const connect = () => {
		setBusy(true);
		setProblem(undefined);
		api("me.createCode", { id: crypto.randomUUID() }).then(
			made => {
				setBusy(false);
				setCode(made);
				changed();
			},
			(cause: unknown) => {
				setBusy(false);
				setProblem(explain(cause));
			},
		);
	};

	return (
		<div className="page">
			<PageHead title="My mesh" about="What is yours on this relay: your machines, your projects, and everything recorded about you.">
				<span>
					Signed in as <strong>{me.name}</strong>
				</span>
				<RoleTag role={me.role} />
			</PageHead>
			{problem && <Failed message={problem} />}
			<Read from={mine}>
				{({ access, machines, first }) => {
					const live = machines.filter(machine => machine.removed_at === undefined);
					// Only the first machine a person ever had is taken on the console's word; later ones are vouched for by one that is in.
					const connectButton = first && (
						<button type="button" className="btn btn-primary" onClick={connect} disabled={busy}>
							<MonitorSmartphone size={15} aria-hidden /> {busy ? "Making a code…" : "Connect a machine"}
						</button>
					);
					return (
						<>
							<Section title="My machines" count={live.length}>
								{live.length === 0 ? (
									<Empty title="No machine of yours is connected" action={connectButton}>
										{first ? (
											"A code joins the omp on one computer to this relay under your name. It works once, for ten minutes."
										) : (
											<>
												You had one here before, and a code from this page lets in only the first. Whoever runs the relay makes you another, on its machine: <code>omp-mesh-relay invite --member {me.name}</code>
											</>
										)}
									</Empty>
								) : (
									<>
										<Machines machines={live} own remove={() => true} />
										<p className="section-note">
											To connect another computer, run <code>/mesh connect</code> in omp on one of these and paste what it gives you into omp on the new one. So these know that it is yours.
										</p>
									</>
								)}
							</Section>
							<Section title="My projects" count={access.length}>
								{access.length === 0 ? (
									<Empty title="You are on no project">Ask an admin to add you, or to add you to a team that has one.</Empty>
								) : (
									<>
										<Table label="My projects and why I have them" columns={columns(history)} rows={access} rowKey={item => item.project.id} initialSort="project" />
										<Check label="Show who added me, and when" checked={history} onChange={setHistory} />
									</>
								)}
							</Section>
						</>
					);
				}}
			</Read>
			<MyMessages me={me} />
			<MyGithub me={me} />
			<MyPasskeys me={me} />
			<MySessions />
			<Recorded />
			{code && (
				<Dialog title="Your join code" onClose={() => setCode(undefined)}>
					<div className="dialog-body">
						{code.code ? (
							<>
								<Secret label="In omp on the computer to connect, type this" value={`/mesh connect ${code.code}`} />
								<p>
									It works once, until {moment(code.expires_at)}. It is shown only now. Whoever has it can join as you, so send it to nobody.
								</p>
							</>
						) : (
							<p>This code was already shown once and cannot be shown again. Make a new one.</p>
						)}
					</div>
					<div className="dialog-foot">
						<button type="button" className="btn btn-primary" onClick={() => setCode(undefined)}>
							Done
						</button>
					</div>
				</Dialog>
			)}
		</div>
	);
}
