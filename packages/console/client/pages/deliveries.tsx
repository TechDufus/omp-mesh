import { type Delivery, DELIVERY_STATES } from "@omp-mesh/api";
import { type ComponentProps, useState } from "react";
import { Empty, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { moment } from "../app/format";
import { useLoad } from "../app/query";
import { api } from "../app/store";
import { PageHead, Read, Section, Select } from "../app/ui";
import { PersonLink, ProjectLink } from "./parts";

type State = Delivery["state"];
type Mark = ComponentProps<typeof Status>;

/** Each state in words a person who has not read about the mesh understands. */
const STATES: Readonly<Record<State, { label: string; about: string; tone: Mark["tone"]; mark: Mark["mark"] }>> = {
	pending: { label: "Waiting", about: "Stored by the relay until the recipient has a conversation open.", tone: "off", mark: "wait" },
	offered: { label: "Being handed over", about: "A conversation of the recipient was asked to take it.", tone: "off", mark: "wait" },
	held: { label: "Held", about: "Waits until the recipient types in that project.", tone: "warn", mark: "paused" },
	granted: { label: "Being delivered", about: "A conversation took it and is adding it.", tone: "off", mark: "wait" },
	unsure: { label: "Being checked", about: "The connection dropped while it was delivered.", tone: "warn", mark: "alert" },
	recorded: { label: "Delivered", about: "It is in the recipient’s conversation.", tone: "ok", mark: "ok" },
	answered: { label: "Answered", about: "The recipient’s agent replied to it.", tone: "ok", mark: "ok" },
	refused: { label: "Refused", about: "The recipient’s side or the relay would not deliver it.", tone: "bad", mark: "stopped" },
	expired: { label: "Expired", about: "Nobody took it within 24 hours.", tone: "bad", mark: "alert" },
	unconfirmed: { label: "Not confirmed", about: "It may or may not have arrived.", tone: "bad", mark: "none" },
};

/** The relay's reason codes, in words. */
const REASONS: Readonly<Record<string, string>> = {
	not_member: "No longer on the project",
	untrusted: "The recipient does not trust the sending machine",
	own_devices_only: "For now only your own machines deliver to each other",
	held_conversation: "The recipient’s conversation is held",
	limit: "A limit was reached",
	waiting: "Waiting for the recipient",
	restored: "The relay was restored from a backup",
	revoked: "A machine was removed",
	unsupported: "The recipient’s omp is too old for it",
};

const COLUMNS: Column<Delivery>[] = [
	{
		key: "from",
		header: "From",
		cell: delivery => (
			<>
				<PersonLink person={delivery.sender.person} />
				<span className="cell-sub mono">{delivery.sender.address}</span>
			</>
		),
	},
	{
		key: "to",
		header: "To",
		cell: delivery => (
			<>
				{delivery.recipient ? <PersonLink person={delivery.recipient} /> : <span className="muted">Nobody chosen yet</span>}
				<span className="cell-sub mono">{delivery.to}</span>
			</>
		),
	},
	{ key: "project", header: "Project", cell: delivery => <ProjectLink project={delivery.project} /> },
	{
		key: "state",
		header: "What became of it",
		cell: delivery => {
			const state = STATES[delivery.state];
			return (
				<>
					<span title={state.about}>
						<Status tone={state.tone} mark={state.mark}>
							{state.label}
						</Status>
					</span>
					{delivery.why && <span className="cell-sub">{REASONS[delivery.why] ?? delivery.why}</span>}
				</>
			);
		},
	},
	{
		key: "sent",
		header: "Sent",
		end: true,
		cell: delivery => (
			<>
				{moment(delivery.sent_at)}
				<span className="cell-sub">
					{delivery.kind === "progress" ? "Progress note, " : ""}up to {delivery.size_kib} KiB
				</span>
			</>
		),
	},
];

const PAGE = 100;

export function DeliveriesPage() {
	const [state, setState] = useState<State | "open" | "">("");
	const [person, setPerson] = useState("");
	const [project, setProject] = useState("");
	const [pages, setPages] = useState(1);
	const filters = { ...(state ? { state } : {}), ...(person ? { person } : {}), ...(project ? { project } : {}) };
	const choices = useLoad("delivery-filters", async () => {
		const [people, projects] = await Promise.all([api("people.list", {}), api("projects.list", {})]);
		return { people: people.items, projects: projects.items };
	});
	const deliveries = useLoad(
		`deliveries:${JSON.stringify(filters)}:${pages}`,
		async () => {
			const items: Delivery[] = [];
			let before: string | undefined;
			for (let page = 0; page < pages; page++) {
				const read = await api("deliveries.list", { ...filters, limit: PAGE, ...(before !== undefined ? { before } : {}) });
				items.push(...read.items);
				before = read.next;
				if (before === undefined) break;
			}
			return { items, more: before !== undefined };
		},
		5000,
	);
	const filtered = state !== "" || person !== "" || project !== "";

	return (
		<div className="page">
			<PageHead title="Deliveries" about="Who sent a message to whom, when, and what became of it. The text of messages is never shown, not even to an owner." />
			<Section title="Messages" note="Newest first">
				<div className="filters" role="search" aria-label="Filter deliveries">
					<Select
						label="State"
						value={state}
						onChange={value => setState(value === "open" ? "open" : (DELIVERY_STATES.find(each => each === value) ?? ""))}
						options={[{ value: "", label: "Any state" }, { value: "open", label: "Still under way" }, ...DELIVERY_STATES.map(each => ({ value: each, label: STATES[each].label }))]}
					/>
					<Select label="Person" value={person} onChange={setPerson} options={[{ value: "", label: "Anyone" }, ...(choices.data?.people ?? []).map(each => ({ value: each.id, label: each.name }))]} />
					<Select label="Project" value={project} onChange={setProject} options={[{ value: "", label: "Any project" }, ...(choices.data?.projects ?? []).map(each => ({ value: each.id, label: each.name }))]} />
				</div>
				<Read from={deliveries} rows={8}>
					{({ items, more }) =>
						items.length === 0 ? (
							<Empty title={filtered ? "No message matches" : "No messages yet"}>
								{filtered ? "Choose Any state, Anyone and Any project to see all of them." : "They appear here when agents of people on a project write to each other."}
							</Empty>
						) : (
							<>
								<Table label="Deliveries, newest first" columns={COLUMNS} rows={items} rowKey={delivery => delivery.id} />
								{more && (
									<div className="actions">
										<button type="button" className="btn" onClick={() => setPages(count => count + 1)}>
											Show older messages
										</button>
									</div>
								)}
							</>
						)
					}
				</Read>
			</Section>
		</div>
	);
}
