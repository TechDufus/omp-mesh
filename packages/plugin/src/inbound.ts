/**
 * Incoming messages of one conversation. A message is offered, taken, granted; only then is its text here. What may happen
 * to it is first decided from the offer, and again from what the sender signed, since an offer is only the relay's word
 * ({@link Inbound} `#lane`):
 *
 * - the answer to an open question of this conversation enters it, and wakes it if need be;
 * - another message, while a run is going on, joins that run at its next step, as omp does for its local agents;
 * - another message, while idle, wakes the agent, which decides what to do about it (D53);
 * - what is over a limit waits at the relay, and its sender is told: over a rate until there is room again, after too many
 *   replies in a row until the person types or releases it. However long one waited, it says how old it is (D54).
 *
 * Only messages of the person's own machines get here at all. What the agent then may do is up to omp's own approvals.
 */
import { type ClientFrame, type ClientFrameOf, type Envelope, MAX_HELD_BYTES, MAX_HOPS, MESSAGE_TTL_MS, parseAddress, type Reason, type RelayFrameOf, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS, verifyStatement, type WaitingItem, type WaitWhy } from "@omp-mesh/protocol";
import type { Journal, JournalEntry } from "./journal";
import { framed, LATE_MS } from "./wording";

type Offer = RelayFrameOf<"offer">;
type Grant = RelayFrameOf<"grant">;
type AckState = ClientFrameOf<"ack">["state"];
/** How a message that may act by itself does so. Otherwise it waits, for the {@link Reason} decided. */
type Lane = "answer" | "aside" | "wake";
/** How it entered the conversation: by itself, into a run already going on, or along with a prompt. */
export type Entry = Lane | "prompt";

const isLane = (decision: Lane | Reason): decision is Lane => decision === "answer" || decision === "aside" || decision === "wake";

/** A grant that took longer than this was held up by a sleeping laptop: its age is no longer known. */
const GRANT_MS = 10_000;
/** How long omp may take to show a message it accepted while idle. */
const SHOW_MS = 5_000;
/** How long a prompt waits for held messages, so that the model reads both together. */
const PROMPT_WAIT_MS = 300;
/** How many read messages are remembered to tell which progress notes are past. */
const READ_KEPT = 32;

/** What tells a message that waits here, or is read, apart from others: who wrote it, to what, and when. */
type Origin = Pick<Envelope, "kind" | "sender" | "sent_at" | "reply_to">;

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
	/** This conversation's address once the relay gave one. */
	readonly address: string | undefined;
	/** The projects this conversation is in. */
	projects(): readonly string[];
	trusts(key: string): boolean;
	deviceKey(device: string): string | undefined;
	send(frame: ClientFrame): boolean;
	/** Publishes this conversation's status, which the relay answers with a heartbeat. */
	publishStatus(): void;
	/** The address a question of this conversation went to, while it is unanswered. */
	asked(id: string): string | undefined;
	/** Whether this conversation is still the one on screen and has a model to work with. */
	able(): boolean;
	idle(): boolean;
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
	/** A message that may be what a question from here waits for is here, and waits for the person. */
	heldHere(message: Pick<Envelope, "id" | "reply_to" | "sender" | "project">, reason: Reason, why?: WaitWhy): void;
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
	because?: string;
}

interface Item {
	envelope: Envelope;
	attempt: number;
	/** Why it waits for the person, and which limit that was. */
	reason?: Reason;
	why?: WaitWhy;
	/** When it was sent, by the relay's count or by the signed time, whichever is longer ago. */
	since: number;
	/** It did not go in when it came. */
	waited: boolean;
	/** The person let it in past the count of replies in a row. */
	released: boolean;
	handedAt?: number;
	/** Set from the hand-over until the model has it: it asks something back. */
	owes?: { late: boolean };
}

/** What decides a lane, from an offer or from a signed message. */
interface Traits {
	member: string;
	kind: Envelope["kind"];
	reply_to?: string;
	hops: number;
	/** How far the signed time is from now. An offer does not have it. */
	offMs: number;
	released: boolean;
}

export class Inbound {
	readonly #host: InboundHost;
	readonly #journal: Journal;
	/** `lane`: what it was taken to do; a reason when it is only fetched, to show the person and give back. */
	readonly #taking = new Map<string, { lane: Lane | Reason; at: number; offer: Offer; released: boolean }>();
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
	readonly #runs: { at: number; member: string }[] = [];
	/** The newest messages the model has read. */
	readonly #read: Origin[] = [];
	/** Messages that wait for this person at the relay, as it last said, and the oldest of them. */
	#held = 0;
	#atRelay: readonly WaitingItem[] = [];
	#atRelayAt = 0;
	/**
	 * Messages the relay said were released, taken past the count of replies since the person was last here. The relay's
	 * word is not signed, so it gets no more of them than the count itself allows.
	 */
	#releases = 0;
	/** Every delivery the relay has listed as waiting: when it comes, it has waited. */
	readonly #wasHeld = new Set<string>();
	/** Progress notes the relay still holds that are not to be shown: their answer has been read. */
	readonly #past = new Set<string>();
	/** `take_held` was sent for the prompt: what is granted now comes with it. */
	#fetching = false;
	/** Statuses sent and heartbeats received on this connection; the relay answers each status with one, in order. */
	#statuses = 0;
	#heartbeats = 0;
	/** Resolves with the heartbeat that is the `at`th. */
	#awaited: { at: number; resolve: () => void } | undefined;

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
			.map(({ envelope, reason, why, since }) => {
				const because = reason === "limit" ? BECAUSE[why === "replies" ? "replies" : "rate"] : undefined;
				return {
					delivery: envelope.id,
					from: envelope.sender.address,
					text: line(envelope.body),
					age_s: Math.max(0, Math.floor((Date.now() - since) / 1000)),
					...(because ? { because } : {}),
				};
			});
	}

	/** The relay's count of messages held for this person, and the oldest of them. */
	held(count: number, items: readonly WaitingItem[] = []): void {
		this.#held = count;
		this.#atRelay = items;
		this.#atRelayAt = Date.now();
		for (const { delivery } of items) this.#wasHeld.add(delivery);
		if (items.length < count) return;
		// All that waits is listed: what else was left to the relay was taken elsewhere, dropped, or has expired.
		const listed = new Set(items.map(item => item.delivery));
		for (const id of this.#parked.keys()) if (!listed.has(id)) this.#parked.delete(id);
	}

	offer(offer: Offer): void {
		const { delivery, attempt, sender } = offer;
		if (sender.member !== this.#host.member) return this.#ack(delivery, attempt, "refused", "own_devices_only");
		const entry = this.#journal.get(delivery);
		if (entry?.done) return this.#ack(delivery, attempt, entry.done);
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		const released = offer.released === true;
		const lane = this.#lane({ member: sender.member, kind: offer.kind, reply_to: offer.reply_to, hops: offer.hops, offMs: 0, released });
		this.#taking.set(delivery, { lane, at: Date.now(), offer, released });
		// One that may not act is fetched all the same, without a run: the person is shown what waits for them.
		this.#host.send({ t: "take", delivery, attempt, run: isLane(lane) && offer.kind === "message" });
	}

	#tracked(id: string): boolean {
		return this.#ready.has(id) || this.#waiting.has(id) || this.#handed.has(id);
	}

	/** The one place that decides what a message may do by itself. */
	#lane({ member, kind, reply_to, hops, offMs, released }: Traits): Lane | Reason {
		const answers = reply_to !== undefined && this.#host.asked(reply_to) !== undefined;
		// Progress is for whoever is at work on it; an idle conversation is not woken for it.
		if (kind === "progress") return answers && !this.#host.idle() ? "answer" : "waiting";
		if ((hops > MAX_HOPS && !(released && this.#releases < MAX_HOPS)) || !this.#withinBudget(member)) return "limit";
		// No relay keeps a message longer than this: one that comes later all the same was kept back, to be acted on now.
		if (offMs > MESSAGE_TTL_MS) return "waiting";
		if (answers) return "answer";
		if (!this.#host.able()) return "waiting";
		// An answer nobody here waits for is a message like any other: its question may have been closed here long ago.
		return this.#host.idle() ? "wake" : "aside";
	}

	/** The relay counts for all of the person's machines; this count holds even if the relay does not. */
	#withinBudget(member: string): boolean {
		const now = Date.now();
		while (this.#runs.length > 0 && now - this.#runs[0].at > RUNS_TOTAL_WINDOW_MS) this.#runs.shift();
		return this.#runs.length < RUNS_TOTAL && this.#runs.filter(run => run.member === member && now - run.at < RUNS_PER_SENDER_WINDOW_MS).length < RUNS_PER_SENDER;
	}

	grant({ delivery, attempt, envelope, age_s, may_run }: Grant): void {
		const taking = this.#taking.get(delivery);
		this.#taking.delete(delivery);
		const parked = this.#parked.get(delivery);
		this.#parked.delete(delivery);
		const entry = this.#journal.get(delivery);
		if (entry?.done) return this.#ack(delivery, attempt, entry.done);
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		if (envelope.id !== delivery || !this.#genuine(envelope)) return this.#refuse(envelope, attempt, delivery, "it is not signed by a machine you added");
		if (!this.#here(envelope)) return this.#refuse(envelope, attempt, delivery, "it was written for another project");
		if (taking && Date.now() - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
		if (this.#past.has(delivery) || this.#read.some(one => supersedes(one, envelope))) return this.#discard(delivery, attempt);
		this.#journal.set(delivery, this.#entry(attempt, false));
		const { kind, reply_to, hops, sent_at, sender } = envelope;
		const now = Date.now();
		const released = taking?.released ?? false;
		const waited = released || parked !== undefined || this.#wasHeld.has(delivery);
		const item: Item = { envelope, attempt, since: Math.min(now - age_s * 1000, sent_at), waited, released };
		if (!taking) {
			// What a prompt asked for, or text nobody asked for: either way it is read only with a prompt.
			this.#waiting.set(delivery, { ...item, reason: parked?.reason, why: parked?.why });
			if (this.#fetching) this.#prompted.add(delivery);
			this.#host.waits();
			return;
		}
		if (!isLane(taking.lane)) return this.#park(item, taking.lane);
		// The signed time is what a relay cannot change. One from the future is no better than an old one.
		const lane = this.#lane({ member: sender.member, kind, reply_to, hops, offMs: Math.abs(now - sent_at), released });
		if (!isLane(lane)) return this.#park(item, lane);
		// What was offered as the answer to a question has to be signed as that. The question may have closed meanwhile.
		if (taking.offer.reply_to !== reply_to || !this.#mayRun(envelope, may_run)) return this.#park(item, "waiting");
		if (kind === "message") {
			this.#runs.push({ at: now, member: sender.member });
			if (released && hops > MAX_HOPS) this.#releases++;
		}
		if (lane === "aside") {
			this.#ready.set(delivery, item);
			// A `wait` in progress ends for it, as for a local agent's message; any other tool finishes first.
			if (this.#waits.size > 0) this.#join();
		} else this.#hand(item, lane).catch(() => this.#putBack(item));
	}

	#mayRun(envelope: Envelope, granted: boolean): boolean {
		return granted || (envelope.kind === "progress" && !this.#host.idle());
	}

	gone(delivery: string): void {
		const taking = this.#taking.get(delivery);
		this.#taking.delete(delivery);
		// The relay holds what it will not let run, which may be what a question from here waits for, marked so or not.
		if (!taking || !isLane(taking.lane) || taking.offer.kind !== "message") return;
		const { reply_to, sender } = taking.offer;
		this.#host.heldHere({ id: delivery, reply_to, sender, project: sender.project }, "limit");
	}

	#genuine(envelope: Envelope): boolean {
		const { sender, id, kind, from, to, project, body, reply_to, hops, sent_at, sig } = envelope;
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
			verifyStatement(key, ["message", this.#host.relayKey, id, kind, from, to, project, body, reply_to ?? "", hops, sent_at], sig)
		);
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
		for (const { envelope } of this.#parked.values()) {
			if (!supersedes(answer, envelope)) continue;
			// The relay has it: it is done with when it is granted again.
			this.#parked.delete(envelope.id);
			this.#past.add(envelope.id);
			dropped = true;
		}
		if (dropped) this.#host.waits();
	}

	/** Leaves a granted message to the relay, which tells its sender and gives it again with a prompt. */
	#park(item: Item, reason: Reason): void {
		const { envelope, attempt } = item;
		this.#ready.delete(envelope.id);
		const why: WaitWhy | undefined = reason !== "limit" ? undefined : envelope.hops > MAX_HOPS && !item.released ? "replies" : "rate";
		// A progress note is not what anyone waits for.
		if (envelope.kind === "message") this.#host.heldHere(envelope, reason, why);
		// Without a connection to say so, it stays here.
		if (this.#host.send({ t: "ack", delivery: envelope.id, attempt, state: "held", reason })) {
			this.#journal.delete(envelope.id);
			this.#parked.set(envelope.id, { ...item, reason, why, waited: true });
		} else this.#waiting.set(envelope.id, { ...item, reason, why, waited: true });
		this.#host.waits();
	}

	/** Something of omp's or of the disk failed: the message stays, for the person's next prompt. */
	#putBack(item: Item): void {
		if (this.#left) return;
		const { id } = item.envelope;
		this.#ready.delete(id);
		this.#handed.delete(id);
		this.#waiting.set(id, item);
		this.#host.waits();
	}

	async #hand(item: Item, how: Entry): Promise<void> {
		const { envelope, attempt } = item;
		const { id, kind, sender, to, reply_to, body } = envelope;
		this.#ready.delete(id);
		this.#waiting.delete(id);
		this.#journal.set(id, this.#entry(attempt, true));
		const asked = reply_to === undefined ? undefined : this.#host.asked(reply_to);
		const ageMs = Date.now() - item.since;
		// An answer to a question of this conversation asks nothing back.
		const owes = kind === "message" && asked === undefined ? { late: how === "prompt" || item.waited || ageMs >= LATE_MS } : undefined;
		this.#handed.set(id, { ...item, owes, handedAt: Date.now() });
		const sentTo = parseAddress(to)?.kind === "conversation" && to !== this.#host.address ? to : undefined;
		const text = framed(body, { from: sender.address, project: envelope.project, member: this.#host.member, asked, note: kind === "progress", sentTo, ageMs });
		this.#host.entering(envelope, how);
		await this.#host.hand(envelope, text);
		this.#host.entered(envelope);
		await this.settle();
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
		this.#fetching = false;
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
		this.#releases = 0;
		const idle = this.#host.idle();
		await this.settle();
		let bytes = 0;
		for (const { envelope } of this.#due()) {
			const size = Buffer.byteLength(envelope.body);
			if (bytes > 0 && bytes + size > MAX_HELD_BYTES) break;
			bytes += size;
			this.#prompted.add(envelope.id);
		}
		if (bytes < MAX_HELD_BYTES && (this.#held > 0 || idle) && this.#host.send({ t: "take_held", max_bytes: MAX_HELD_BYTES - bytes })) {
			this.#fetching = true;
			const answered = Promise.withResolvers<void>();
			// The relay answers in order: the heartbeat of a status sent from here on follows all that was fetched. One of
			// an earlier status, still on its way, must not be taken for it.
			this.#host.publishStatus();
			this.#awaited = { at: this.#statuses, resolve: answered.resolve };
			await Promise.race([answered.promise, Bun.sleep(waitMs)]);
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

	/** The relay answered a status, and so everything asked before it. */
	pong(): void {
		this.#heartbeats++;
		if (!this.#awaited || this.#heartbeats < this.#awaited.at) return;
		this.#awaited.resolve();
		this.#awaited = undefined;
		this.#fetching = false;
	}

	/**
	 * Compares what omp accepted with what it kept: only the latter was read for certain. One that was taken for lost and
	 * showed up after all no longer waits.
	 */
	async settle(): Promise<void> {
		if (this.#handed.size + this.#waiting.size === 0) return;
		const recorded = this.#host.recorded();
		const seen = [...this.#handed.values(), ...this.#due()].filter(({ envelope }) => recorded.has(envelope.id));
		// Before anything is awaited: what the agent writes meanwhile has to know what its model has.
		for (const item of seen) {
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
		this.#taking.clear();
		this.#fetching = false;
		this.#awaited?.resolve();
		this.#awaited = undefined;
		this.#statuses = 0;
		this.#heartbeats = 0;
	}

	/** After a new connection: what became of everything this machine had taken. */
	reconcile(open: { delivery: string; attempt: number }[]): void {
		for (const { delivery, attempt } of open) {
			if (this.#taking.has(delivery)) continue;
			const verdict = this.#journal.verdict(delivery);
			if (verdict === "busy") continue;
			this.#ack(delivery, attempt, this.#tracked(delivery) ? "queued" : verdict);
		}
	}

	/**
	 * The conversation is left. What omp never got goes back at once, while there is still a connection; for the rest the
	 * session file tells later, whichever omp of this machine asks.
	 */
	close(): void {
		this.#left = true;
		for (const { envelope, attempt } of [...this.#waiting.values(), ...this.#ready.values()]) this.#ack(envelope.id, attempt, "released");
		this.#waiting.clear();
		this.#ready.clear();
		this.#handed.clear();
		this.#parked.clear();
	}

	#ack(delivery: string, attempt: number, state: AckState, reason?: Reason): void {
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

/** What the person reads in `/mesh` after "waits" for a limit; news and old mail need no reason. */
const BECAUSE = {
	rate: "for room in a limit on messages between agents",
	replies: `for you: agents wrote more than ${MAX_HOPS} replies in a row`,
};

/**
 * Someone else's text as the person's terminal shows it: nothing that could move the cursor, change colours or turn the
 * reading order, and only so much of it, saying how much is left out.
 */
function shown(text: string, max: number): string {
	const plain = text.replace(/\r\n?|\t/g, found => (found === "\t" ? " " : "\n")).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
	return plain.length <= max ? plain : `${plain.slice(0, max).toWellFormed()}… [shortened: ${plain.length - max} more characters]`;
}
