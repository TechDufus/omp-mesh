import { type Delivery, DELIVERY_STATES, type Me } from "@omp-mesh/api";
import { type ComponentProps, useState } from "react";
import { Empty, Failed, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { ago, moment } from "../app/format";
import { usePaged } from "../app/paged";
import { useLoad } from "../app/query";
import { navigate } from "../app/route";
import { api } from "../app/store";
import { Confirm, PageHead, Read, Section, Select } from "../app/ui";
import { choice, PersonLink, ProjectLink } from "./parts";

type State = Delivery["state"];
type Mark = ComponentProps<typeof Status>;
/** A state, or a group of them as `deliveries.list` takes it; empty for any. */
type Filter = State | "open" | "failed" | "";

/** Each state in words a person who has not read about the mesh understands. */
const STATES: Readonly<Record<State, { label: string; about: string; tone: Mark["tone"]; mark: Mark["mark"] }>> = {
	pending: { label: "Waiting", about: "Stored by the relay until the recipient has a conversation open.", tone: "off", mark: "wait" },
	offered: { label: "Being handed over", about: "A conversation of the recipient was asked to take it.", tone: "off", mark: "wait" },
	held: { label: "Held", about: "Waits at the relay: for a limit to have room, or for the recipient.", tone: "warn", mark: "paused" },
	granted: { label: "Being delivered", about: "A conversation took it and is adding it.", tone: "off", mark: "wait" },
	unsure: { label: "Being checked", about: "The connection dropped while it was delivered.", tone: "warn", mark: "alert" },
	recorded: { label: "Delivered", about: "It is in the recipient’s conversation.", tone: "ok", mark: "ok" },
	answered: { label: "Answered", about: "The recipient’s agent replied to it.", tone: "ok", mark: "ok" },
	refused: { label: "Refused", about: "The recipient’s side or the relay would not deliver it.", tone: "bad", mark: "stopped" },
	expired: { label: "Expired", about: "Nobody took it within 24 hours.", tone: "bad", mark: "alert" },
	unconfirmed: { label: "Not confirmed", about: "It may or may not have arrived.", tone: "bad", mark: "none" },
};

/** Only what a person dropped is refused without a reason. */
const DROPPED: (typeof STATES)[State] = { label: "Dropped", about: "A person dropped it before anyone read it.", tone: "off", mark: "stopped" };

/** The relay's reason codes, in words. */
const REASONS: Readonly<Record<string, string>> = {
	not_member: "No longer on the project",
	untrusted: "The recipient does not trust the sending machine",
	own_devices_only: "The recipient only accepts messages from their own machines",
	held_conversation: "The recipient’s conversation is held",
	limit: "A limit was reached",
	waiting: "Waiting for the recipient",
	restored: "The relay was restored from a backup",
	revoked: "A machine was removed",
	unsupported: "The recipient’s omp is too old for it",
};

/** What holds a message that waits at the relay, and what ends that. */
function holds({ rule, for: whom }: NonNullable<Delivery["waiting"]>): string {
	// The sender of an unanswered question to anyone is told only what they wrote to.
	const picked = whom.startsWith("anyone@");
	if (rule === "rate") return `Over a limit: it goes in ${picked ? "" : `to ${whom} `}by itself once there is room`;
	const prompt = picked ? "a prompt from whoever was picked" : whom.includes("@") ? `a prompt in ${whom}` : `a prompt from ${whom}`;
	return `${rule === "replies" ? "Too many replies in a row: waits" : "Waits"} for ${prompt}, or a release`;
}

/** One cannot open another's page as a member. */
const columns = (me: Me): Column<Delivery>[] => {
	const person = (ref: Delivery["sender"]["person"]) => (me.rights === "member" ? ref.name : <PersonLink person={ref} />);
	return [
		{
			key: "from",
			header: "From",
			cell: delivery => (
				<>
					{person(delivery.sender.person)}
					<span className="cell-sub mono">{delivery.sender.address}</span>
				</>
			),
		},
		{
			key: "to",
			header: "To",
			cell: delivery => (
				<>
					{delivery.recipient ? person(delivery.recipient) : <span className="muted">{delivery.state === "pending" ? "Nobody chosen yet" : "Not named"}</span>}
					<span className="cell-sub mono">{delivery.to}</span>
				</>
			),
		},
		{ key: "project", header: "Project", cell: delivery => <ProjectLink project={delivery.project} /> },
		{
			key: "state",
			header: "What became of it",
			cell: delivery => {
				const state = delivery.state === "refused" && delivery.why === undefined ? DROPPED : STATES[delivery.state];
				return (
					<>
						<span title={state.about}>
							<Status tone={state.tone} mark={state.mark}>
								{state.label}
							</Status>
						</span>
						{delivery.waiting ? (
							<>
								<span className="cell-sub">{holds(delivery.waiting)}</span>
								<span className="cell-sub">Held {ago(delivery.waiting.since)}</span>
							</>
						) : (
							delivery.why && <span className="cell-sub">{REASONS[delivery.why] ?? delivery.why}</span>
						)}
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
};

/** Only the person a message is for lets it in; what a rate holds goes in by itself. */
const releasable = (delivery: Delivery, me: Me) => delivery.state === "held" && delivery.waiting?.rule !== "rate" && delivery.recipient?.id === me.id;
/** Either side drops what nobody has taken yet. */
const droppable = (delivery: Delivery, me: Me) =>
	(delivery.state === "pending" || delivery.state === "offered" || delivery.state === "held") && (delivery.sender.person.id === me.id || delivery.recipient?.id === me.id);

interface Asked {
	delivery: Delivery;
	what: "release" | "drop";
}

/** Messages as rows, with what the viewer may still do to their own. */
export function Deliveries({ me, label, rows }: { me: Me; label: string; rows: readonly Delivery[] }) {
	const [asked, setAsked] = useState<Asked>();
	const actions: Column<Delivery> = {
		key: "actions",
		header: "Actions",
		quiet: true,
		end: true,
		cell: delivery => (
			<span className="actions">
				{releasable(delivery, me) && (
					<button type="button" className="btn btn-small" onClick={() => setAsked({ delivery, what: "release" })}>
						Release<span className="sr-only"> the message from {delivery.sender.address}</span>
					</button>
				)}
				{droppable(delivery, me) && (
					<button type="button" className="btn btn-small btn-danger" onClick={() => setAsked({ delivery, what: "drop" })}>
						Drop<span className="sr-only"> the message from {delivery.sender.address}</span>
					</button>
				)}
			</span>
		),
	};
	const any = rows.some(delivery => releasable(delivery, me) || droppable(delivery, me));
	return (
		<>
			<Table label={label} columns={any ? [...columns(me), actions] : columns(me)} rows={rows} rowKey={delivery => delivery.id} />
			{asked?.what === "release" && <Release delivery={asked.delivery} onClose={() => setAsked(undefined)} />}
			{asked?.what === "drop" && <Drop delivery={asked.delivery} onClose={() => setAsked(undefined)} />}
		</>
	);
}

function Release({ delivery, onClose }: { delivery: Delivery; onClose: () => void }) {
	return (
		<Confirm
			gives
			title="Release this message?"
			confirm="Release message"
			onClose={onClose}
			effects={async () => [
				`The message from ${delivery.sender.address} to ${delivery.to} is offered to your agents again.`,
				"A limit on how often messages start work still holds: over one, it waits again.",
				...(delivery.waiting?.rule === "other" ? ["If what held it has not changed, as for a progress note, it waits again."] : []),
			]}
			onConfirm={async () => {
				await api("me.releaseDelivery", { delivery: delivery.id });
				return "Released the message.";
			}}
		/>
	);
}

function Drop({ delivery, onClose }: { delivery: Delivery; onClose: () => void }) {
	return (
		<Confirm
			title="Drop this message?"
			confirm="Drop message"
			onClose={onClose}
			effects={async () => [`Nobody gets the message from ${delivery.sender.address} to ${delivery.to}.`, "Its sender is told that a person dropped it, and not to send it again.", "This cannot be undone."]}
			onConfirm={async () => {
				await api("me.cancelDelivery", { delivery: delivery.id });
				return "Dropped the message.";
			}}
		/>
	);
}

const PAGE = 100;

export function DeliveriesPage({ me, query }: { me: Me; query: URLSearchParams }) {
	// In the address, so that a link can open the list filtered.
	const asked = query.get("state");
	const state: Filter = asked === "open" || asked === "failed" ? asked : (DELIVERY_STATES.find(each => each === asked) ?? "");
	const [person, setPerson] = useState("");
	const [project, setProject] = useState("");
	const filters = { ...(state ? { state } : {}), ...(person ? { person } : {}), ...(project ? { project } : {}) };
	const choices = useLoad("delivery-filters", async () => {
		const [people, projects] = await Promise.all([api("people.list", {}), api("projects.list", {})]);
		return { people: people.items, projects: projects.items };
	});
	const deliveries = usePaged(
		`deliveries:${JSON.stringify(filters)}`,
		(before?: string) => api("deliveries.list", { ...filters, limit: PAGE, ...(before !== undefined ? { before } : {}) }),
		delivery => delivery.id,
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
						onChange={value => navigate(value ? `#/deliveries?state=${value}` : "#/deliveries")}
						options={[
							{ value: "", label: "Any state" },
							{ value: "open", label: "Still under way" },
							{ value: "failed", label: "Not delivered" },
							...DELIVERY_STATES.map(each => ({ value: each, label: STATES[each].label })),
						]}
					/>
					<Select label="Person" value={person} onChange={setPerson} options={[{ value: "", label: "Anyone" }, ...(choices.data?.people ?? []).map(each => ({ value: each.id, label: choice(each.name, each.github?.login) }))]} />
					<Select label="Project" value={project} onChange={setProject} options={[{ value: "", label: "Any project" }, ...(choices.data?.projects ?? []).map(each => ({ value: each.id, label: each.name }))]} />
				</div>
				<Read from={deliveries} rows={8}>
					{({ items, next }) =>
						items.length === 0 ? (
							<Empty title={filtered ? "No message matches" : "No messages yet"}>
								{filtered ? "Choose Any state, Anyone and Any project to see all of them." : "They appear here when agents of people on a project write to each other."}
							</Empty>
						) : (
							<>
								<Deliveries me={me} label="Deliveries, newest first" rows={items} />
								{deliveries.problem && <Failed message={deliveries.problem} />}
								{next !== undefined && (
									<div className="actions">
										<button type="button" className="btn" onClick={deliveries.older} aria-disabled={deliveries.busy || undefined}>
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
