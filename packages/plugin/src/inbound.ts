/**
 * Incoming messages of one conversation. A message is offered, taken, granted; only then is its text here. What may happen
 * to it is first decided from the offer, and again from what the sender signed, since an offer is only the relay's word
 * ({@link Inbound} `#lane`):
 *
 * - the answer to an open question of this conversation enters it, and wakes it if need be;
 * - another message, while a run is going on, joins that run at its next step, as omp does for its local agents;
 * - another message, while idle, wakes the agent, which decides what to do about it (D53);
 * - a progress note nobody is at work on, and what no model can read, wait at the relay for the person's next prompt.
 *
 * Nothing waits for how many came before it, unless the person set a limit on this machine: then it goes in by itself once
 * there is room (D56). However long one waited, it says how old it is (D54).
 *
 * A pinned contact on a joined project can only wake an idle conversation with a direct message. Its text is information,
 * and what the agent then may do is up to omp's own approvals.
 */
import { type ClientFrame, type ClientFrameOf, type Envelope, HOUR, MAX_HELD_BYTES, MAX_HOPS, MAX_RUN_AGE_MS, MESSAGE_TTL_MS, parseAddress, type Peer, type Reason, type RelayFrameOf, verifyStatement, type WaitingItem } from "@omp-mesh/protocol";
import type { Journal, JournalEntry, Origin } from "./journal";
import { framed, LATE_MS } from "./wording";

type Offer = RelayFrameOf<"offer">;
type Grant = RelayFrameOf<"grant">;
type AckState = ClientFrameOf<"ack">["state"];
/** How a message that may act by itself does so. */
type Lane = "answer" | "aside" | "wake";
/** Otherwise it waits: for the person, or for room in the limit they set here. */
type Wait = "waiting" | "limit";
/** How it entered the conversation: by itself, into a run already going on, or along with a prompt. */
export type Entry = Lane | "prompt";

const isLane = (decision: Lane | Wait): decision is Lane => decision !== "waiting" && decision !== "limit";

/** A grant that took longer than this was held up by a sleeping laptop: its age is no longer known. */
const GRANT_MS = 10_000;
/** How long omp may take to show a message it accepted while idle. */
const SHOW_MS = 5_000;
/** How long a prompt waits for held messages, so that the model reads both together. */
const PROMPT_WAIT_MS = 300;
/** How many read messages are remembered to tell which progress notes are past. */
const READ_KEPT = 32;

/** Whether reading `answer` leaves nothing to say for `note`, a progress note that announced it. */
function supersedes(answer: Origin, note: Origin): boolean {
	return (
		note.kind === "progress" &&
		answer.kind === "message" &&
		answer.sender.address === note.sender.address &&
		answer.sent_at >= note.sent_at &&
		(note.reply_to === undefined || answer.reply_to === undefined || answer.reply_to === note.reply_to)
	);
}

/**
 * Whom the agent may be writing back to: who sent what the model has read and not written to since. A write is marked as
 * following a message (`reply_to`) only when nothing else can be meant: it is the only one read from there in the run
 * going on, and it did not wait. Whether it answers it is never claimed.
 */
export class Owed {
	/** `id`: what the next write follows, when that is known. `open`: the next write there writes back. */
	readonly #by = new Map<string, { project: string; id?: string; open: boolean }>();

	/** The model has this message. `late`: it waited, and the agent may be at something else by now. */
	read({ id, project, sender }: Pick<Envelope, "id" | "project" | "sender">, late: boolean): void {
		const open = this.#by.get(sender.address)?.open === true;
		this.#by.set(sender.address, { project, id: open || late ? undefined : id, open: true });
	}

	/** What a write to this address writes back to; `project` is kept after the run too, to sign for it. */
	to(address: string): { project: string; id?: string; open: boolean } | undefined {
		return this.#by.get(address);
	}

	/** A message was written there; `was` is what {@link to} gave before it was sent. */
	wrote(address: string, was: object | undefined): void {
		if (this.#by.get(address) === was) this.#by.delete(address);
	}

	/** The run is over: a later one that writes there may mean anything by it. */
	runEnded(): void {
		for (const [address, { project }] of this.#by) this.#by.set(address, { project, open: false });
	}

	keys(): IterableIterator<string> {
		return this.#by.keys();
	}

	clear(): void {
		this.#by.clear();
	}
}

export interface InboundHost {
	readonly relayKey: string;
	readonly member: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	/** How many runs an hour messages may start or join here, where the person set that. */
	readonly maxRunsPerHour: number | undefined;
	/** This conversation's address once the relay gave one. */
	readonly address: string | undefined;
	/** The projects this conversation is in. */
	projects(): readonly string[];
	trusts(key: string): boolean;
	deviceKey(device: string): string | undefined;
	/** Signing key of this exact verified device, while both endpoints still share the signed project. */
	peerKey?: (member: string, project: string, device: string, address: string) => string | undefined;
	/** A hint from current presence, looked up only after verifying the signed sender and project. */
	peerGithub?: (member: string, project: string) => Peer["github"];
	/** Opens a cross-account body only after its signature and scope have been verified. */
	openPeerBody?: (envelope: Envelope) => Promise<string | undefined>;
	/** Reserves room in the recipient's cross-account run budget after authentication, before handing text to omp. */
	reservePeerRun?: (member: string, delivery: string, now: number) => boolean;
	send(frame: ClientFrame): boolean;
	/** Publishes this conversation's status, which the relay answers with a heartbeat. */
	publishStatus(): void;
	/** The address a question of this conversation went to, while it is unanswered. */
	asked(id: string): string | undefined;
	/** Whether this conversation is still the one on screen and has a model to work with. */
	able(): boolean;
	idle(): boolean;
	/** A paused run can still own the conversation even when it is not streaming. */
	peerIdle?(): boolean;
	/** The message is about to be given to omp: whatever must be true before the model can read it is made so here. */
	entering(envelope: Envelope, how: Entry): void;
	/** Gives the text to omp as a message from a teammate. */
	hand(envelope: Envelope, body: string): Promise<void>;
	/** omp has the message. */
	entered(envelope: Envelope): void;
	/** The model can read a message that asks something back, or may: not a note, not an answer to a question from here. */
	read(envelope: Envelope, late: boolean): void;
	queued(from: string): boolean;
	recorded(): ReadonlySet<string>;
	persist(): Promise<void>;
	/** A message is here and has to wait. True when it may be what a question from here waits for, and the agent was told. */
	heldHere(message: Pick<Envelope, "id" | "reply_to" | "sender" | "project">, wait: Wait): boolean;
	/** Tells the person. Never a message's text: omp keeps a notice for good, and shows the message itself once it enters. */
	notice(text: string): void;
	/** Something started or stopped to wait for the person. */
	waits(): void;
}

/** A message that waits for the person, as `/mesh` lists it: harmless to a terminal, and shortened. */
export interface Pending {
	delivery: string;
	from: string;
	text: string;
	age_s: number;
	/** It waits for room in the limit the person set here. */
	limited: boolean;
}

interface Item {
	envelope: Envelope;
	attempt: number;
	/** What it waits for, once it has to. */
	wait?: Wait;
	/** When it was sent, by the relay's count or by the signed time, whichever is longer ago. */
	since: number;
	/** It did not go in when it came. */
	waited: boolean;
	handedAt?: number;
	/** A project IRC record is not a receipt until its standalone turn's context admitted it. */
	peerWake?: "pending" | "projected";
	/** Set from the hand-over until the model has it: it asks something back. */
	owes?: { late: boolean };
}

/** What decides a lane, from an offer or from a signed message. */
interface Traits {
	kind: Envelope["kind"];
	reply_to?: string;
	/** How far the signed time is from now. An offer does not have it. */
	offMs: number;
}

type Take = { lane: Lane | Wait; at: number; offer: Offer; acceptedSignature?: string };

export class Inbound {
	readonly #host: InboundHost;
	readonly #journal: Journal;
	#own: RelayFrameOf<"inbox">["own"] = "automatic";
	#others: RelayFrameOf<"inbox">["others"] = "ask";
	/** A local choice authorizes only the exact signed message shown, never just an id supplied by the relay. */
	#previewed?: Pick<Envelope, "id" | "sig">;
	#accepted?: Pick<Envelope, "id" | "sig">;
	/** `lane`: what it was taken to do, or why it is only fetched, to show the person and give back. */
	readonly #taking = new Map<string, Take>();
	/** The exact takes whose signed ciphertext is being opened on this connection. */
	readonly #opening = new Map<string, Take>();
	/** Granted, to join the run going on at its next step. */
	readonly #ready = new Map<string, Item>();
	/** Granted, to enter with the person's next prompt. */
	readonly #waiting = new Map<string, Item>();
	/** Given to omp, not yet seen in the session. */
	readonly #handed = new Map<string, Item>();
	/** Left to the relay for the person; its text is remembered for `/mesh` to show. */
	readonly #parked = new Map<string, Item>();
	/** Those of {@link #waiting} that came along with the prompt whose run is starting or going on. */
	readonly #prompted = new Set<string>();
	/** Tool calls of the conversation itself now running, and which of them are `wait`. */
	readonly #tools = new Set<string>();
	readonly #waits = new Set<string>();
	/** The conversation was left: nothing is kept for it any more. */
	#left = false;
	/** When messages started or joined a run here, in the last hour; kept only where a limit is set. */
	readonly #runs: number[] = [];
	/**
	 * Fetched once and over the limit here: the relay offers them again every minute, which needs no text a second time.
	 * `told`: the agent knows of it.
	 */
	readonly #over = new Map<string, { item: Item; told: boolean }>();
	/** The newest messages the model has read. */
	readonly #read: Origin[] = [];
	/** Messages that wait for this person at the relay, as it last said, and the oldest of them. */
	#held = 0;
	#atRelay: readonly WaitingItem[] = [];
	#atRelayAt = 0;
	/** Every delivery the relay has listed as waiting: when it comes, it has waited. */
	readonly #wasHeld = new Set<string>();
	/** Progress notes the relay still holds that are not to be shown: their answer has been read. */
	readonly #past = new Set<string>();
	/** `take_held` was sent for the prompt: what is granted now comes with it, up to this heartbeat. */
	#fetching = 0;
	/** Statuses sent and heartbeats received on this connection; the relay answers each status with one, in order. */
	#statuses = 0;
	#heartbeats = 0;
	/** Who waits for which heartbeat, the first one first. */
	readonly #awaited: { at: number; resolve: (answered: boolean) => void }[] = [];

	constructor(host: InboundHost, journal: Journal) {
		this.#host = host;
		this.#journal = journal;
	}

	/** Messages that wait for the person, here or at the relay. */
	get waiting(): number {
		return this.#waiting.size + this.#held - this.#atRelay.filter(({ delivery }) => this.#past.has(delivery)).length;
	}

	/** The oldest of what waits at the relay, as old as it is now. */
	waitingAtRelay(): readonly WaitingItem[] {
		const since = Math.floor((Date.now() - this.#atRelayAt) / 1000);
		return this.#atRelay.filter(({ delivery }) => !this.#past.has(delivery)).map(item => ({ ...item, age_s: item.age_s + since }));
	}

	/** What waits for the person, here or back at the relay, oldest first, for them to see. */
	pending(): Pending[] {
		const line = (text: string) => shown(text, 200).replaceAll("\n", " ");
		return [...this.#due(), ...this.#parked.values()]
			.sort((a, b) => a.envelope.sent_at - b.envelope.sent_at)
			.map(({ envelope, since, wait }) => ({
				delivery: envelope.id,
				from: envelope.sender.address,
				text: line(envelope.body),
				age_s: Math.max(0, Math.floor((Date.now() - since) / 1000)),
				limited: wait === "limit",
			}));
	}

	/** The relay's count of messages held for this person, and the oldest of them. */
	held(count: number, items: readonly WaitingItem[] = []): void {
		this.#held = count;
		this.#atRelay = items;
		this.#atRelayAt = Date.now();
		for (const { delivery } of items) {
			// Its answer may have been read before this omp was started.
			if (!this.#wasHeld.has(delivery) && this.#journal.get(delivery)?.done) this.#past.add(delivery);
			this.#wasHeld.add(delivery);
		}
		if (items.length < count) return;
		// All that waits is listed: what else was left to the relay was taken elsewhere, dropped, or has expired.
		const listed = new Set(items.map(item => item.delivery));
		for (const id of this.#parked.keys()) if (!listed.has(id)) this.#parked.delete(id);
	}

	policy(own: RelayFrameOf<"inbox">["own"], others: RelayFrameOf<"inbox">["others"]): void {
		this.#others = others;
		if (own === this.#own) return;
		this.#own = own;
		if (own !== "queue") return;
		const had = this.#waiting.size > 0 || this.#parked.size > 0;
		for (const item of [...this.#waiting.values(), ...this.#ready.values()]) {
			this.#ack(item.envelope.id, item.attempt, "released");
		}
		this.#waiting.clear();
		this.#ready.clear();
		this.#prompted.clear();
		this.#parked.clear();
		if (had) this.#host.waits();
	}

	/** This path never takes a delivery, writes a journal entry, or calls an agent hook. */
	async preview(envelope: Envelope): Promise<string | undefined> {
		this.#previewed = undefined;
		const { id, sig, sender, project, sent_at, expires_at } = envelope;
		if (this.#left || expires_at <= Date.now()) return;
		let body: string | undefined;
		if (sender.member === this.#host.member) {
			if (!this.#genuine(envelope) || !this.#here(envelope)) return;
			body = envelope.body;
		} else {
			const key = this.#peerKey(envelope, project);
			const open = this.#host.openPeerBody;
			if (!key || !open || envelope.from !== sender.address || envelope.kind !== "message" || envelope.reply_to !== undefined || !this.#signed(envelope, key)) return;
			try {
				body = await open.call(this.#host, envelope);
			} catch {
				return;
			}
			if (this.#left || this.#peerKey(envelope, project) !== key || this.#host.openPeerBody !== open) return;
			if (Math.abs(Date.now() - sent_at) >= MESSAGE_TTL_MS || expires_at <= Date.now()) return;
		}
		if (body === undefined) return;
		this.#previewed = { id, sig };
		return shown(body, body.length);
	}

	authorize(delivery: string): void {
		this.#accepted = this.#previewed?.id === delivery ? this.#previewed : undefined;
		this.#previewed = undefined;
	}

	cancelAuthorization(delivery: string): void {
		if (this.#accepted?.id === delivery) this.#accepted = undefined;
	}

	#automatic(offer: Offer): boolean {
		if (offer.sender.member === this.#host.member) return this.#own === "automatic";
		return this.#others === "automatic" || (this.#others === "ask" && offer.allowed === true);
	}

	offer(offer: Offer): void {
		const { delivery, attempt, sender } = offer;
		if (this.#opening.has(delivery)) return;
		const peer = sender.member !== this.#host.member;
		const acceptedSignature = offer.accepted && this.#accepted?.id === delivery ? this.#accepted.sig : undefined;
		this.cancelAuthorization(delivery);
		if (peer && (offer.kind !== "message" || offer.reply_to !== undefined || !this.#host.openPeerBody || !this.#host.reservePeerRun || !this.#peerKey(offer))) {
			return this.#ack(delivery, attempt, "refused", "own_devices_only");
		}
		if (offer.accepted ? !acceptedSignature : !this.#automatic(offer)) return this.#ack(delivery, attempt, "released");
		const entry = this.#journal.get(delivery);
		if (entry?.peerWake) return this.#report(delivery, attempt, entry);
		const done = entry?.done;
		if (done === "refused") return this.#ack(delivery, attempt, done);
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		if (peer && !done && !this.#peerIdle()) return this.#ack(delivery, attempt, "released");
		// That something was read the relay believes only once it has granted it; until then it would offer it again and again.
		const lane = done ? "waiting" : peer ? "wake" : this.#lane({ kind: offer.kind, reply_to: offer.reply_to, offMs: 0 });
		const over = this.#over.get(delivery);
		if (lane === "limit" && over) return this.#park({ ...over.item, attempt }, "limit");
		this.#taking.set(delivery, { lane, at: Date.now(), offer, acceptedSignature });
		// Own-device text may also be fetched without a run, to show the person what waits for them.
		const sent = this.#host.send({ t: "take", delivery, attempt, run: isLane(lane) && offer.kind === "message" });
		if (peer && !sent) this.#taking.delete(delivery);
	}

	#tracked(id: string): boolean {
		return this.#ready.has(id) || this.#waiting.has(id) || this.#handed.has(id);
	}

	/** The one place that decides what a message may do by itself. */
	#lane({ kind, reply_to, offMs }: Traits): Lane | Wait {
		const answers = reply_to !== undefined && this.#host.asked(reply_to) !== undefined;
		// Progress is for whoever is at work on it; an idle conversation is not woken for it.
		if (kind === "progress") return answers && !this.#host.idle() ? "answer" : "waiting";
		// No relay keeps a message longer than this: one that comes later all the same was kept back, to be acted on now.
		if (offMs > MESSAGE_TTL_MS) return "waiting";
		if (this.#full()) return "limit";
		if (answers) return "answer";
		if (!this.#host.able()) return "waiting";
		// An answer nobody here waits for is a message like any other: its question may have been closed here long ago.
		return this.#host.idle() ? "wake" : "aside";
	}

	/** Whether the limit the person set here has no room. */
	#full(): boolean {
		const limit = this.#host.maxRunsPerHour;
		if (limit === undefined) return false;
		while (this.#runs.length > 0 && Date.now() - this.#runs[0] >= HOUR) this.#runs.shift();
		return this.#runs.length >= limit;
	}

	grant(grant: Grant): void {
		const { delivery, attempt, envelope, age_s, may_run } = grant;
		if (this.#opening.has(delivery)) return;
		const taking = this.#taking.get(delivery);
		this.#taking.delete(delivery);
		const parked = this.#parked.get(delivery);
		this.#parked.delete(delivery);
		const entry = this.#journal.get(delivery);
		if (entry?.peerWake) return this.#report(delivery, attempt, entry);
		if (entry?.done) return this.#ack(delivery, attempt, entry.done);
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		if (taking?.acceptedSignature) {
			if (taking.offer.attempt !== attempt || taking.acceptedSignature !== envelope.sig) return this.#ack(delivery, attempt, "refused", "untrusted");
		} else if (taking ? !this.#automatic(taking.offer) : this.#own === "queue") return this.#ack(delivery, attempt, "released");
		if (envelope.sender.member !== this.#host.member || (taking && taking.offer.sender.member !== this.#host.member)) {
			if (this.#left) return;
			if (!taking || taking.lane !== "wake" || taking.offer.attempt !== attempt) return this.#ack(delivery, attempt, "refused", "untrusted");
			if (Date.now() - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
			void this.#grantPeer(grant, taking);
			return;
		}
		if (envelope.id !== delivery || !this.#genuine(envelope)) return this.#refuse(envelope, attempt, delivery, "it is not signed by a machine you added");
		if (!this.#here(envelope)) return this.#refuse(envelope, attempt, delivery, "it was written for another project");
		if (taking && Date.now() - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
		if (this.#read.some(one => supersedes(one, envelope))) return this.#discard(delivery, attempt);
		this.#journal.set(delivery, this.#entry(attempt, false));
		const { kind, reply_to, sent_at } = envelope;
		const now = Date.now();
		const waited = taking?.offer.released === true || parked !== undefined || this.#over.has(delivery) || this.#wasHeld.has(delivery);
		const item: Item = { envelope, attempt, since: Math.min(now - age_s * 1000, sent_at), waited };
		if (!taking) {
			// What a prompt asked for, or text nobody asked for: either way it is read only with a prompt.
			this.#waiting.set(delivery, { ...item, wait: parked?.wait });
			this.#over.delete(delivery);
			if (this.#fetching) this.#prompted.add(delivery);
			this.#host.waits();
			return;
		}
		if (taking.acceptedSignature && kind === "progress" && this.#host.able()) {
			this.#hand(item, "prompt").catch(() => this.#putBack(item));
			return;
		}
		if (!isLane(taking.lane)) return this.#park(item, taking.lane);
		// The signed time is what a relay cannot change. One from the future is no better than an old one.
		const lane = this.#lane({ kind, reply_to, offMs: Math.abs(now - sent_at) });
		if (!isLane(lane)) return this.#park(item, lane);
		// What was offered as the answer to a question has to be signed as that. The question may have closed meanwhile.
		if (taking.offer.reply_to !== reply_to || !this.#mayRun(envelope, may_run)) return this.#park(item, "waiting");
		if (kind === "message" && this.#host.maxRunsPerHour !== undefined) this.#runs.push(now);
		this.#over.delete(delivery);
		if (lane === "aside") {
			this.#ready.set(delivery, item);
			// A `wait` in progress ends for it, as for a local agent's message; any other tool finishes first.
			if (this.#waits.size > 0) this.#join();
		} else this.#hand(item, lane).catch(() => this.#putBack(item));
	}

	/** A wake is reserved for an idle recipient, including while another hand-over is still in flight. */
	#peerIdle(): boolean {
		return !this.#left && this.#fetching === 0 && this.#handed.size === 0 && this.#host.able() && (this.#host.peerIdle?.() ?? this.#host.idle());
	}

	#peerKey({ sender, to }: Pick<Offer, "sender" | "to">, signedProject?: string): string | undefined {
		const from = parseAddress(sender.address);
		const target = parseAddress(to);
		if (!sender.on_project || from?.kind !== "conversation" || from.member !== sender.member || !target || target.kind === "anyone" || target.member !== this.#host.member) return;
		if (target.kind === "conversation" && to !== this.#host.address) return;
		// The offer has no signed project. For a conversation address, its sender's project is only a routing hint.
		const project = target.kind === "person" ? target.project : sender.project;
		if (sender.project !== project || (signedProject !== undefined && project !== signedProject) || !this.#host.projects().includes(project)) return;
		return this.#host.peerKey?.(sender.member, project, sender.device, sender.address);
	}

	async #grantPeer({ delivery, attempt, envelope, age_s, may_run }: Grant, taking: Take): Promise<void> {
		const { offer } = taking;
		const { id, kind, from, to, project, sender, reply_to, sent_at, hops } = envelope;
		const key = this.#peerKey(envelope, project);
		if (id !== delivery || kind !== "message" || reply_to !== undefined || from !== sender.address || sender.address !== offer.sender.address ||
			sender.member !== offer.sender.member || sender.device !== offer.sender.device || sender.project !== offer.sender.project || to !== offer.to || key === undefined || !this.#signed(envelope, key)) {
			return this.#refuse(envelope, attempt, delivery, "it is not a direct message signed by a verified contact on this project");
		}
		const grantedAt = Date.now();
		const since = Math.min(grantedAt - age_s * 1000, sent_at);
		if (grantedAt - since >= MAX_RUN_AGE_MS || sent_at - grantedAt >= MAX_RUN_AGE_MS || hops > MAX_HOPS) return this.#ack(delivery, attempt, "refused", "limit");
		if (!this.#peerIdle()) return this.#ack(delivery, attempt, "released");
		if (!may_run || !this.#host.reservePeerRun) return this.#ack(delivery, attempt, "held", "limit");
		const open = this.#host.openPeerBody;
		if (!open) return this.#refuse(envelope, attempt, delivery, "encrypted contact messages are not available here");

		const address = this.#host.address;
		this.#opening.set(delivery, taking);
		let body: string | undefined;
		try {
			body = await open.call(this.#host, envelope);
		} catch {
			// An opening failure is an untrusted body, not an error to display.
		}
		if (this.#opening.get(delivery) !== taking) return;
		this.#opening.delete(delivery);
		if (this.#peerKey(envelope, project) !== key || this.#host.openPeerBody !== open) {
			return this.#refuse(envelope, attempt, delivery, "the verified contact is no longer available on this project");
		}
		if (body === undefined) return this.#refuse(envelope, attempt, delivery, "its encrypted text could not be opened");
		const now = Date.now();
		if (now - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
		if (now - since >= MAX_RUN_AGE_MS || sent_at - now >= MAX_RUN_AGE_MS) return this.#ack(delivery, attempt, "refused", "limit");
		if (this.#host.address !== address || !this.#peerIdle() || (!taking.acceptedSignature && !this.#automatic(offer))) return this.#ack(delivery, attempt, "released");
		// Journal first: a crash after the durable reservation must never release this delivery as unread.
		if (!this.#journal.claimWake(delivery, this.#entry(attempt, true))) {
			const prior = this.#journal.get(delivery);
			if (prior) return this.#report(delivery, attempt, prior);
			return this.#ack(delivery, attempt, "held", "limit");
		}
		if (!this.#host.reservePeerRun?.(sender.member, delivery, now)) {
			this.#journal.delete(delivery);
			return this.#ack(delivery, attempt, "held", "limit");
		}
		// No await or queue between these checks and hand-over. A prompt never substitutes for a new offer and grant.
		const item = { envelope, attempt, since, waited: offer.accepted === true || offer.released === true || this.#wasHeld.has(delivery) };
		this.#hand(item, "wake", body).catch(() => {
			if (this.#handed.has(id)) this.#putBack(item);
		});
	}

	#mayRun(envelope: Envelope, granted: boolean): boolean {
		return granted || (envelope.kind === "progress" && !this.#host.idle());
	}

	/** Taken by another conversation, or taken back: nothing of it waits here. */
	gone(delivery: string): void {
		this.cancelAuthorization(delivery);
		this.#taking.delete(delivery);
		this.#opening.delete(delivery);
	}

	#genuine(envelope: Envelope): boolean {
		const { sender, from, to } = envelope;
		const key = this.#host.deviceKey(sender.device);
		const target = parseAddress(to);
		return (
			sender.member === this.#host.member &&
			sender.address === from &&
			parseAddress(from)?.kind === "conversation" &&
			from.startsWith(`${sender.member}@`) &&
			(target?.kind === "anyone" || (target !== undefined && target.member === this.#host.member)) &&
			key !== undefined &&
			this.#host.trusts(key) &&
			this.#signed(envelope, key)
		);
	}

	#signed({ id, kind, from, to, project, body, reply_to, hops, sent_at, sig }: Envelope, key: string): boolean {
		return verifyStatement(key, ["message", this.#host.relayKey, id, kind, from, to, project, body, reply_to ?? "", hops, sent_at], sig);
	}

	/**
	 * Whether a genuine message was written for a place this conversation is in. The project is signed, so a relay cannot
	 * change it, but it can hand over what was written for elsewhere; a sender names a project both sides serve.
	 */
	#here({ to, project }: Envelope): boolean {
		const target = parseAddress(to);
		return this.#host.projects().includes(project) && (target?.kind === "conversation" || target?.project === project);
	}

	#refuse(envelope: Envelope, attempt: number, delivery: string, why: string): void {
		this.#journal.set(delivery, this.#entry(attempt, false, "refused"));
		this.#host.notice(`A message that claims to be from ${envelope.sender.address} was refused: ${why}.`);
		this.#ack(delivery, attempt, "refused", "untrusted");
	}

	/** A progress note whose answer has been read is done with, unshown. */
	#discard(delivery: string, attempt: number): void {
		this.#ready.delete(delivery);
		this.#waiting.delete(delivery);
		this.#prompted.delete(delivery);
		this.#journal.set(delivery, this.#entry(attempt, false, "recorded"));
		this.#ack(delivery, attempt, "recorded");
	}

	/** The model has read `answer`: the notes that announced it are not shown any more. */
	#passed(answer: Origin): void {
		if (answer.kind !== "message") return;
		this.#read.push(answer);
		if (this.#read.length > READ_KEPT) this.#read.shift();
		let dropped = false;
		for (const { envelope, attempt } of [...this.#ready.values(), ...this.#waiting.values()]) {
			if (!supersedes(answer, envelope)) continue;
			this.#discard(envelope.id, attempt);
			dropped = true;
		}
		// What the relay has is done with when it is granted again, to whichever omp of this machine. An earlier one may have left it there.
		for (const id of new Set([...this.#parked.keys(), ...this.#atRelay.map(({ delivery }) => delivery)])) {
			const entry = this.#journal.get(id);
			if (!entry?.left || !supersedes(answer, entry.left)) continue;
			this.#journal.set(id, this.#entry(entry.attempt, false, "recorded"));
			this.#parked.delete(id);
			this.#past.add(id);
			dropped = true;
		}
		if (dropped) this.#host.waits();
	}

	/** Leaves a granted message to the relay, which tells its sender and gives it again: with a prompt, or over a limit also in a while. */
	#park(item: Item, wait: Wait): void {
		const { envelope, attempt } = item;
		this.#ready.delete(envelope.id);
		// A progress note is not what anyone waits for, and a further try is no news once the agent knows.
		const told = this.#over.get(envelope.id)?.told || (envelope.kind === "message" && this.#host.heldHere(envelope, wait));
		if (wait === "limit") {
			for (const [id, { item: old }] of this.#over) if (old.envelope.expires_at < Date.now()) this.#over.delete(id);
			this.#over.set(envelope.id, { item: { ...item, waited: true }, told });
		} else this.#over.delete(envelope.id);
		// Without a connection to say so, it stays here.
		if (this.#host.send({ t: "ack", delivery: envelope.id, attempt, state: "held", reason: wait })) {
			const { kind, sender, sent_at, reply_to } = envelope;
			if (kind === "progress") this.#journal.set(envelope.id, { ...this.#entry(attempt, false), left: { kind, sender, sent_at, reply_to } });
			else this.#journal.delete(envelope.id);
			if (this.#own !== "queue") this.#parked.set(envelope.id, { ...item, wait, waited: true });
		} else if (this.#own !== "queue") this.#waiting.set(envelope.id, { ...item, wait, waited: true });
		this.#host.waits();
	}

	/** Only one's own devices may try again with a prompt. A project wake stays spent even if omp lost it. */
	#putBack(item: Item): void {
		if (this.#left) return;
		const { id, sender } = item.envelope;
		this.#ready.delete(id);
		this.#handed.delete(id);
		if (sender.member !== this.#host.member) return this.#ack(id, item.attempt, "unconfirmed");
		this.#waiting.set(id, item);
		this.#host.waits();
	}

	async #hand(item: Item, how: Entry, body = item.envelope.body): Promise<void> {
		const { envelope, attempt } = item;
		const { id, kind, sender, to, reply_to } = envelope;
		this.#ready.delete(id);
		this.#waiting.delete(id);
		if (sender.member === this.#host.member) this.#journal.set(id, this.#entry(attempt, true));
		const asked = reply_to === undefined ? undefined : this.#host.asked(reply_to);
		const ageMs = Date.now() - item.since;
		// An answer to a question of this conversation asks nothing back.
		const owes = kind === "message" && asked === undefined ? { late: how === "prompt" || item.waited || ageMs >= LATE_MS } : undefined;
		this.#handed.set(id, { ...item, owes, handedAt: Date.now(), peerWake: sender.member === this.#host.member ? undefined : "pending" });
		const sentTo = parseAddress(to)?.kind === "conversation" && to !== this.#host.address ? to : undefined;
		const github = sender.member === this.#host.member ? undefined : this.#host.peerGithub?.(sender.member, envelope.project);
		const text = framed(body, { from: sender.address, project: envelope.project, member: this.#host.member, github, asked, note: kind === "progress", sentTo, ageMs });
		this.#host.entering(envelope, how);
		try {
			await this.#host.hand(envelope, text);
		} catch (error) {
			// A failed native wake can already have entered the session. Persist that evidence if it did.
			if (sender.member === this.#host.member || !this.#host.recorded().has(id)) throw error;
		}
		if (sender.member === this.#host.member) this.#host.entered(envelope);
		await this.settle();
	}

	/** Called synchronously by the model context hook. A lost or abandoned hand-over cannot be revived. */
	project(id: string): boolean {
		const item = this.#handed.get(id);
		if (item?.peerWake !== "pending") return false;
		item.peerWake = "projected";
		return true;
	}

	/** Gives the run going on what waits to join it. */
	#join(): void {
		for (const item of [...this.#ready.values()]) this.#hand(item, "aside").catch(() => this.#putBack(item));
	}

	/** A tool call of the conversation starts. */
	toolStarted(callId: string, tool: string): void {
		this.#tools.add(callId);
		if (tool !== "wait") return;
		this.#waits.add(callId);
		this.#join();
	}

	/**
	 * A tool call of the conversation has ended. With none left the run takes another step, so what is given to omp now is
	 * read in it, and interrupts nothing.
	 */
	toolEnded(callId: string): void {
		this.#waits.delete(callId);
		if (this.#tools.delete(callId) && this.#tools.size === 0) this.#join();
	}

	/** A new step of the run: a call that ended without saying so is over too. */
	stepStarted(): void {
		this.#tools.clear();
		this.#waits.clear();
	}

	/** The run is over. What could not join it wakes the agent, as when idle. */
	runEnded(): void {
		this.stepStarted();
		this.#prompted.clear();
		this.#fetching = 0;
		for (const item of [...this.#ready.values()]) this.#hand(item, "wake").catch(() => this.#putBack(item));
	}

	/** Waiting messages, oldest first. */
	#due(): Item[] {
		return [...this.#waiting.values()].sort((a, b) => a.envelope.sent_at - b.envelope.sent_at);
	}

	/**
	 * The person typed, or asked for what waits. Waiting messages go to omp before this returns, as far as they are here
	 * within `waitMs`, so that they join this prompt; those that arrive later join the run it started. At most
	 * {@link MAX_HELD_BYTES} of them. Resolves with how many went.
	 */
	async prompted(waitMs = PROMPT_WAIT_MS): Promise<number> {
		const idle = this.#host.idle();
		await this.settle();
		let bytes = 0;
		for (const { envelope } of this.#due()) {
			const size = Buffer.byteLength(envelope.body);
			if (bytes > 0 && bytes + size > MAX_HELD_BYTES) break;
			bytes += size;
			this.#prompted.add(envelope.id);
		}
		if (this.#own !== "queue" && bytes < MAX_HELD_BYTES && (this.#held > 0 || idle) && this.#host.send({ t: "take_held", max_bytes: MAX_HELD_BYTES - bytes })) {
			// The heartbeat of a status sent from here on follows all that was fetched.
			this.#host.publishStatus();
			this.#fetching = this.#statuses;
			await Promise.race([this.answered(), Bun.sleep(waitMs)]);
		} else this.#host.publishStatus();
		return this.handWaiting();
	}

	/** Call only while a run of the person's own is about to start or going on. */
	async handWaiting(): Promise<number> {
		let handed = 0;
		for (const item of this.#due()) {
			const { envelope, attempt } = item;
			if (!this.#prompted.delete(envelope.id)) continue;
			// Nor a note whose answer comes along.
			if (this.#due().some(one => this.#prompted.has(one.envelope.id) && supersedes(one.envelope, envelope))) this.#discard(envelope.id, attempt);
			else {
				await this.#hand(item, "prompt");
				handed++;
			}
		}
		return handed;
	}

	/** A status was sent. */
	statusSent(): void {
		this.#statuses++;
	}

	/**
	 * Resolves with true once the relay has answered the status sent last, and so everything asked before it: it answers in
	 * order. That of an earlier status, still on its way, is not taken for it. False when the connection is gone first.
	 */
	answered(): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		this.#awaited.push({ at: this.#statuses, resolve });
		return promise;
	}

	/** The relay answered a status. Returns whether that was the last one sent. */
	pong(): boolean {
		this.#heartbeats++;
		if (this.#heartbeats >= this.#fetching) this.#fetching = 0;
		const answered = this.#awaited.filter(({ at }) => at <= this.#heartbeats);
		this.#awaited.splice(0, answered.length);
		for (const { resolve } of answered) resolve(true);
		return this.#heartbeats >= this.#statuses;
	}

	/**
	 * Compares what omp accepted with what it kept: only the latter was read for certain. One that was taken for lost and
	 * showed up after all no longer waits.
	 */
	async settle(): Promise<void> {
		if (this.#handed.size + this.#waiting.size === 0) return;
		const recorded = this.#host.recorded();
		const seen: Item[] = [];
		// Before anything is awaited: what the agent writes meanwhile has to know what its model has.
		for (const item of [...this.#handed.values(), ...this.#due()]) {
			if (!recorded.has(item.envelope.id)) continue;
			// A standalone wake is projected before message_end. A prompt fold is persisted first.
			if (item.peerWake === "pending") {
				this.#putBack(item);
				continue;
			}
			if (item.peerWake === "projected") {
				this.#host.entered(item.envelope);
				item.peerWake = undefined;
			}
			seen.push(item);
			if (item.owes) this.#host.read(item.envelope, item.owes.late);
			item.owes = undefined;
		}
		if (seen.length > 0) await this.#host.persist();
		let waited = false;
		for (const { envelope, attempt } of seen) {
			this.#handed.delete(envelope.id);
			if (this.#waiting.delete(envelope.id)) waited = true;
			this.#journal.set(envelope.id, this.#entry(attempt, true, "recorded"));
			this.#ack(envelope.id, attempt, "recorded");
		}
		if (waited) this.#host.waits();
		for (const { envelope } of seen) this.#passed(envelope);
		for (const item of [...this.#handed.values()]) {
			// A rewind or a cleared context empties omp's queue without a word.
			const lost = this.#host.idle() && Date.now() - (item.handedAt ?? 0) > SHOW_MS && !this.#host.queued(item.envelope.sender.address);
			if (lost) this.#putBack(item);
		}
	}

	/** The connection is gone: what was asked for over it will not come. */
	disconnected(): void {
		this.#previewed = undefined;
		this.#accepted = undefined;
		this.#taking.clear();
		this.#opening.clear();
		this.#fetching = 0;
		for (const { resolve } of this.#awaited.splice(0)) resolve(false);
		this.#statuses = 0;
		this.#heartbeats = 0;
	}

	/** After a new connection: what became of everything this machine had taken. */
	reconcile(open: { delivery: string; attempt: number }[]): void {
		for (const { delivery, attempt } of open) {
			if (this.#taking.has(delivery) || this.#opening.has(delivery)) continue;
			this.#report(delivery, attempt);
		}
	}

	/** A replay and a reconnect get the same answer, even when the original acknowledgement was lost. */
	#report(delivery: string, attempt: number, entry?: JournalEntry): void {
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		const verdict = this.#journal.verdict(delivery, entry);
		if (verdict !== "busy") this.#ack(delivery, attempt, verdict);
	}

	/**
	 * The conversation is left. What omp never got goes back at once, while there is still a connection; for the rest the
	 * session file tells later, whichever omp of this machine asks.
	 */
	close(): void {
		this.#left = true;
		for (const { offer } of this.#opening.values()) this.#ack(offer.delivery, offer.attempt, "released");
		this.#opening.clear();
		for (const { envelope, attempt } of [...this.#waiting.values(), ...this.#ready.values()]) this.#ack(envelope.id, attempt, "released");
		this.#waiting.clear();
		this.#ready.clear();
		this.#handed.clear();
		this.#parked.clear();
	}

	#ack(delivery: string, attempt: number, state: AckState | "unconfirmed", reason?: Reason): void {
		// An issued sealed grant cannot come in with a prompt. The relay ends it unconfirmed on this signal.
		if (state === "unconfirmed") {
			state = "held";
			reason = "waiting";
		}
		this.#host.send({ t: "ack", delivery, attempt, state, reason });
	}

	#entry(attempt: number, handed: boolean, done?: JournalEntry["done"]): Omit<JournalEntry, "pid" | "started"> {
		const { sessionId, sessionFile } = this.#host;
		return {
			attempt,
			sessionId,
			handed,
			...(sessionFile ? { sessionFile } : {}),
			...(done ? { done } : {}),
		};
	}
}

/**
 * Someone else's text as the person's terminal shows it: nothing that could move the cursor, change colours or turn the
 * reading order, and only so much of it, saying how much is left out.
 */
function shown(text: string, max: number): string {
	const plain = text.replace(/\r\n?|\t/g, found => (found === "\t" ? " " : "\n")).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
	return plain.length <= max ? plain : `${plain.slice(0, max).toWellFormed()}… [shortened: ${plain.length - max} more characters]`;
}
