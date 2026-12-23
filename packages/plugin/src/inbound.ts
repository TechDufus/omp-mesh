/**
 * Incoming messages of one conversation. A message is offered, taken, granted; only then is its text here. What may happen
 * to it is first decided from the offer, and again from what the sender signed, since an offer is only the relay's word
 * ({@link Inbound} `#lane`):
 *
 * - the answer to an open question of this conversation enters it, and may wake it;
 * - another message, while a run is going on, joins that run at its next step, as omp does for its local agents;
 * - another message, while idle, is answered in a side turn that has no tools; message and answer enter with the person's
 *   next prompt;
 * - what is over a limit, old, or meant for another conversation waits at the relay for the person, and its sender is told.
 *
 * A message never starts a run that has tools, except the answer to an open question.
 */
import { type ClientFrame, type ClientFrameOf, type Envelope, MAX_HELD_BYTES, MAX_HOPS, MAX_RUN_AGE_MS, parseAddress, type Reason, type RelayFrameOf, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS, verifyStatement } from "@omp-mesh/protocol";
import type { Journal, JournalEntry } from "./journal";
import { type Earlier, framed, NOTED, questionPrompt } from "./wording";

type Offer = RelayFrameOf<"offer">;
type Grant = RelayFrameOf<"grant">;
type AckState = ClientFrameOf<"ack">["state"];
/** How a message that may act by itself does so. Otherwise it waits, for the {@link Reason} decided. */
type Lane = "answer" | "aside" | "side";
/** How it entered the conversation: by itself, into a run already going on, or along with a prompt. */
export type Entry = "answer" | "aside" | "prompt";

const isLane = (decision: Lane | Reason): decision is Lane => decision === "answer" || decision === "aside" || decision === "side";

/** A grant that took longer than this was held up by a sleeping laptop: its age is no longer known. */
const GRANT_MS = 10_000;
/** How long omp may take to show a message it accepted while idle. */
const SHOW_MS = 5_000;
/** How long a prompt waits for held messages, so that the model reads both together. */
const PROMPT_WAIT_MS = 300;

export interface InboundHost {
	readonly relayKey: string;
	readonly member: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	/** The process's one record of what omp holds unasked. */
	readonly unasked: Unasked;
	/** This conversation's address once the relay gave one. */
	readonly address: string | undefined;
	/** The projects this conversation is in. */
	projects(): readonly string[];
	trusts(key: string): boolean;
	deviceKey(device: string): string | undefined;
	send(frame: ClientFrame): boolean;
	/** The address a question of this conversation went to, while it is unanswered. */
	asked(id: string): string | undefined;
	/** Why this conversation must not answer by itself. */
	silent(): "held_conversation" | "waiting" | undefined;
	idle(): boolean;
	/** The message is about to be given to omp: whatever must be true before the model can read it is made so here. */
	entering(envelope: Envelope, how: Entry, answered: boolean): void;
	/** Gives the text to omp as a message from a teammate. */
	hand(envelope: Envelope, body: string): Promise<void>;
	/** omp has the message. */
	entered(envelope: Envelope): void;
	queued(from: string): boolean;
	recorded(): ReadonlySet<string>;
	persist(): Promise<void>;
	sideTurn(prompt: string, signal: AbortSignal): Promise<string>;
	/** Sends a side turn's answer, marked as automatic; rejects when it must not or cannot leave. */
	reply(to: Envelope, text: string): Promise<void>;
	/** The answer to an open question is here and waits for the person. */
	heldHere(askedId: string, from: string, reason: Reason): void;
	/** Tells the person. Never a message's text: omp keeps a notice for good, and shows the message itself once it enters. */
	notice(text: string): void;
	/** Something started to wait for the person. */
	waits(): void;
}

/** A message that waits for the person, as `/mesh` lists it: harmless to a terminal, and shortened. */
export interface Pending {
	from: string;
	text: string;
	/** What was answered in the person's name. */
	answer?: string;
	because?: string;
}

interface Item {
	envelope: Envelope;
	attempt: number;
	/** What a side turn answered; the text is still to enter the conversation. */
	answer?: string;
	/** Why it waits for the person. */
	reason?: Reason;
	handedAt?: number;
}

/** What decides a lane, from an offer or from a signed message. */
interface Traits {
	member: string;
	kind: Envelope["kind"];
	to: string;
	reply_to?: string;
	hops: number;
	ageMs: number;
}

/**
 * What omp was given unasked and may still hold in its queue. A queue outlives the connection, `/mesh leave` included, so
 * this lives as long as the process and not as long as an {@link Inbound}.
 */
export class Unasked {
	/** Given to omp since the last run ended. */
	readonly #queued = new Set<string>();
	/** Not in the session when their run ended: omp starts a run by itself for what it still holds. */
	readonly #stranded = new Set<string>();

	add(id: string): void {
		this.#queued.add(id);
	}

	runEnded(recorded: () => ReadonlySet<string>): void {
		if (this.#queued.size === 0) return;
		const seen = recorded();
		for (const id of this.#queued) if (!seen.has(id)) this.#stranded.add(id);
		this.#queued.clear();
	}

	/** The person typed: what runs now is theirs. */
	prompted(): void {
		this.#stranded.clear();
	}

	/**
	 * Whether the model call about to be made is of a run that omp started by itself for a message that missed the end of
	 * the run it was to join. Such a run must not happen: a message never starts one.
	 */
	startedRun(messages: readonly { role: string; customType?: string; display?: boolean; details?: unknown }[]): boolean {
		if (this.#stranded.size === 0) return false;
		let found = false;
		for (let at = messages.length - 1; at >= 0; at--) {
			const { role, customType, display, details } = messages[at];
			if (role === "assistant") break;
			// Something else started this run: a prompt, a tool's result, a job's news, another agent.
			if (role === "user" || role === "toolResult") return false;
			if (role !== "custom" || (!display && customType !== "irc:incoming")) continue;
			const id = typeof details === "object" && details !== null && "id" in details ? details.id : undefined;
			if (customType !== "irc:incoming" || typeof id !== "string" || !this.#stranded.has(id)) return false;
			found = true;
		}
		if (found) this.#stranded.clear();
		return found;
	}
}

export class Inbound {
	readonly #host: InboundHost;
	readonly #journal: Journal;
	/** `lane`: what it was taken to do; a reason when it is only fetched, to show the person and give back. */
	readonly #taking = new Map<string, { lane: Lane | Reason; at: number; from: string; reply_to?: string }>();
	/** Granted, to join the run going on at its next step. */
	readonly #ready = new Map<string, Item>();
	/** Being answered in a side turn, or next in line for one. */
	readonly #answering = new Map<string, Item>();
	/** Answered, to enter with the person's next prompt. */
	readonly #kept = new Map<string, Item>();
	/** Granted, to enter with the person's next prompt. */
	readonly #waiting = new Map<string, Item>();
	/** Given to omp, not yet seen in the session. */
	readonly #handed = new Map<string, Item>();
	/** Left to the relay for the person; its text is remembered so that side turns know of it. */
	readonly #parked = new Map<string, Item>();
	/** Those of {@link #kept} and {@link #waiting} that came along with the prompt whose run is starting or going on. */
	readonly #prompted = new Set<string>();
	/** Tool calls of the conversation itself now running, and which of them are `wait`. */
	readonly #tools = new Set<string>();
	readonly #waits = new Set<string>();
	/** Ends every side turn when the conversation is left: its answer belongs to no other one. */
	readonly #left = new AbortController();
	readonly #runs: { at: number; member: string }[] = [];
	/** Messages that wait for this person at the relay, as it last said. */
	#held = 0;
	/** `take_held` was sent for the prompt: what is granted now comes with it. */
	#fetching = false;
	#sides: Promise<void> = Promise.resolve();
	#pong: (() => void) | undefined;

	constructor(host: InboundHost, journal: Journal) {
		this.#host = host;
		this.#journal = journal;
		const kept = journal.kept(host.sessionId);
		const recorded = kept.length > 0 ? host.recorded() : undefined;
		for (const [id, entry] of kept) {
			const { attempt, handed, kept: message } = entry;
			if (!message) continue;
			if (handed && recorded?.has(id)) journal.set(id, this.#entry(attempt, true, "recorded"));
			else this.#kept.set(id, { envelope: message.envelope, attempt, answer: message.answer });
		}
	}

	/** Messages that wait for the person, here or at the relay. */
	get waiting(): number {
		return this.#kept.size + this.#waiting.size + this.#held;
	}

	/** Who sent those of them that a side turn answered in the person's name. */
	get answered(): string[] {
		return [...this.#kept.values()].map(({ envelope }) => envelope.sender.address);
	}

	/** What waits for the person, here or back at the relay, oldest first, for them to see. */
	pending(): Pending[] {
		const line = (text: string) => shown(text, 200).replaceAll("\n", " ");
		return [...this.#due(), ...this.#parked.values()]
			.sort((a, b) => a.envelope.sent_at - b.envelope.sent_at)
			.map(({ envelope, answer, reason }) => {
				const because = reason && BECAUSE[reason];
				return { from: envelope.sender.address, text: line(envelope.body), ...(answer === undefined ? {} : { answer: line(answer) }), ...(because ? { because } : {}) };
			});
	}

	/** The relay's count of messages held for this person. */
	held(count: number): void {
		this.#held = count;
	}

	offer(offer: Offer): void {
		const { delivery, attempt, sender } = offer;
		if (sender.member !== this.#host.member) return this.#ack(delivery, attempt, "refused", "own_devices_only");
		const entry = this.#journal.get(delivery);
		if (entry?.done) return this.#ack(delivery, attempt, entry.done);
		if (entry?.kept) return this.#ack(delivery, attempt, "side_answered");
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		const lane = this.#lane({ member: sender.member, kind: offer.kind, to: offer.to, reply_to: offer.reply_to, hops: offer.hops, ageMs: offer.age_s * 1000 });
		this.#taking.set(delivery, { lane, at: Date.now(), from: sender.address, reply_to: offer.reply_to });
		// One that may not act is fetched all the same, without a run: the person is shown what waits for them.
		this.#host.send({ t: "take", delivery, attempt, run: isLane(lane) && offer.kind === "message" });
	}

	#tracked(id: string): boolean {
		return this.#ready.has(id) || this.#answering.has(id) || this.#kept.has(id) || this.#waiting.has(id) || this.#handed.has(id);
	}

	/** The one place that decides what a message may do by itself. */
	#lane({ member, kind, to, reply_to, hops, ageMs }: Traits): Lane | Reason {
		const answers = reply_to !== undefined && this.#host.asked(reply_to) !== undefined;
		// Progress is for whoever is at work on it; an idle conversation is not woken for it.
		if (kind === "progress") return answers && !this.#host.idle() ? "answer" : "waiting";
		if (hops > MAX_HOPS || !this.#withinBudget(member)) return "limit";
		if (ageMs > MAX_RUN_AGE_MS) return "waiting";
		if (answers) return "answer";
		// The answer to a question some earlier conversation asked, or a message for an earlier one, is news for the person.
		if (reply_to !== undefined || (parseAddress(to)?.kind === "conversation" && to !== this.#host.address)) return "waiting";
		return this.#host.silent() ?? (this.#host.idle() ? "side" : "aside");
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
		const reason = this.#parked.get(delivery)?.reason;
		this.#parked.delete(delivery);
		const entry = this.#journal.get(delivery);
		if (entry?.done) return this.#ack(delivery, attempt, entry.done);
		if (entry?.kept) return this.#ack(delivery, attempt, "side_answered");
		if (this.#tracked(delivery)) return this.#ack(delivery, attempt, "queued");
		if (envelope.id !== delivery || !this.#genuine(envelope)) return this.#refuse(envelope, attempt, delivery, "it is not signed by a machine you added");
		if (!this.#here(envelope)) return this.#refuse(envelope, attempt, delivery, "it was written for another project");
		if (taking && Date.now() - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
		this.#journal.set(delivery, this.#entry(attempt, false));
		const item: Item = { envelope, attempt };
		if (!taking) {
			// What a prompt asked for, or text nobody asked for: either way it is read only with a prompt.
			this.#waiting.set(delivery, { ...item, reason });
			if (this.#fetching) this.#prompted.add(delivery);
			this.#host.waits();
			return;
		}
		if (!isLane(taking.lane)) return this.#park(item, taking.lane);
		const { kind, to, reply_to, hops, sent_at, sender } = envelope;
		// The relay says how old a message is; the signed time is what it cannot change. One from the future is no fresher.
		const ageMs = Math.max(age_s * 1000, Math.abs(Date.now() - sent_at));
		const lane = this.#lane({ member: sender.member, kind, to, reply_to, hops, ageMs });
		if (!isLane(lane)) return this.#park(item, lane);
		// What was offered as the answer to an open question has to be that, and the other way round.
		if ((lane === "answer") !== (taking.lane === "answer") || !this.#mayRun(envelope, may_run)) return this.#park(item, "waiting");
		if (kind === "message") this.#runs.push({ at: Date.now(), member: sender.member });
		if (lane === "answer") {
			this.#hand(item, "answer").catch(() => this.#putBack(item));
		} else if (lane === "aside") {
			this.#ready.set(delivery, item);
			// A `wait` in progress ends for it, as for a local agent's message; any other tool finishes first.
			if (this.#waits.size > 0) this.#join();
		} else this.#answer(item);
	}

	#mayRun(envelope: Envelope, granted: boolean): boolean {
		return granted || (envelope.kind === "progress" && !this.#host.idle());
	}

	gone(delivery: string): void {
		const taking = this.#taking.get(delivery);
		this.#taking.delete(delivery);
		// The relay holds an answer it will not let run: whoever waits for it must hear of that.
		if (taking?.lane === "answer") this.#heldAnswer(taking.reply_to, taking.from, "limit");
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

	/** Leaves a granted message to the relay, which tells its sender and gives it again with a prompt. */
	#park(item: Item, reason: Reason): void {
		const { envelope, attempt } = item;
		this.#answering.delete(envelope.id);
		this.#ready.delete(envelope.id);
		this.#heldAnswer(envelope.reply_to, envelope.sender.address, reason);
		// Without a connection to say so, it stays here.
		if (this.#host.send({ t: "ack", delivery: envelope.id, attempt, state: "held", reason })) {
			this.#journal.delete(envelope.id);
			this.#parked.set(envelope.id, { ...item, reason });
		} else this.#waiting.set(envelope.id, { ...item, reason });
		this.#host.waits();
	}

	/**
	 * What reached the conversation and is not in it yet, so that a side turn does not answer as if for the first time:
	 * the newest that fit in {@link MAX_HELD_BYTES}, at least one.
	 */
	#earlier(except: string): { earlier: Earlier[]; omitted: boolean } {
		const all = [...this.#kept.values(), ...this.#waiting.values(), ...this.#parked.values()]
			.filter(({ envelope }) => envelope.id !== except)
			.sort((a, b) => a.envelope.sent_at - b.envelope.sent_at);
		let start = all.length;
		for (let bytes = 0; start > 0; start--) {
			const { envelope, answer } = all[start - 1];
			bytes += Buffer.byteLength(envelope.body) + Buffer.byteLength(answer ?? "");
			if (bytes > MAX_HELD_BYTES && start < all.length) break;
		}
		return { earlier: all.slice(start).map(({ envelope, answer }) => ({ from: envelope.sender.address, body: envelope.body, answer })), omitted: start > 0 };
	}

	#heldAnswer(replyTo: string | undefined, from: string, reason: Reason): void {
		if (replyTo !== undefined && this.#host.asked(replyTo) !== undefined) this.#host.heldHere(replyTo, from, reason);
	}

	/** Something of omp's or of the disk failed: the message stays, for the person's next prompt. */
	#putBack(item: Item): void {
		if (this.#left.signal.aborted) return;
		const { id } = item.envelope;
		this.#ready.delete(id);
		this.#answering.delete(id);
		this.#handed.delete(id);
		(item.answer === undefined ? this.#waiting : this.#kept).set(id, item);
		this.#host.waits();
	}

	#answer(item: Item): void {
		this.#answering.set(item.envelope.id, item);
		this.#sides = this.#sides.then(() => this.#side(item)).catch(() => this.#putBack(item));
	}

	async #side(item: Item): Promise<void> {
		const { envelope, attempt } = item;
		const { id, sender, body } = envelope;
		const { signal } = this.#left;
		if (signal.aborted || !this.#answering.has(id)) return;
		// Read in the meantime: it needs no answer beside the conversation.
		if (this.#host.recorded().has(id)) {
			this.#answering.delete(id);
			this.#journal.set(id, this.#entry(attempt, true, "recorded"));
			return this.#ack(id, attempt, "recorded");
		}
		const silent = this.#host.silent();
		if (silent) return this.#park(item, silent);
		try {
			const { earlier, omitted } = this.#earlier(id);
			const answer = (await this.#host.sideTurn(questionPrompt(sender.address, this.#host.member, body, earlier, omitted), signal)).trim();
			if (signal.aborted) return;
			// Held since: such a conversation answers nothing, whatever it has already written.
			if (answer !== "" && answer !== NOTED && !this.#host.silent()) {
				await this.#replyWith(item, answer);
				return;
			}
		} catch {
			// No model, no connection, or an answer that must not leave: the person sees the question instead.
		}
		if (signal.aborted) return;
		this.#park(item, this.#host.silent() ?? "waiting");
	}

	/** Sends the answer, and keeps message and answer until they are in the conversation. */
	async #replyWith(item: Item, answer: string): Promise<void> {
		const { envelope, attempt } = item;
		const { id } = envelope;
		const kept: Item = { envelope, attempt, answer };
		// Written down before it leaves: after a crash it must not be answered a second time.
		this.#journal.set(id, this.#entry(attempt, false, undefined, kept));
		this.#answering.delete(id);
		this.#kept.set(id, kept);
		try {
			await this.#host.reply(envelope, answer);
		} catch (error) {
			if (this.#kept.delete(id)) {
				this.#answering.set(id, item);
				this.#journal.set(id, this.#entry(attempt, false));
			}
			throw error;
		}
		if (this.#left.signal.aborted) return;
		this.#ack(id, attempt, "side_answered");
		this.#host.waits();
	}

	async #hand(item: Item, how: Entry): Promise<void> {
		const { envelope, attempt, answer } = item;
		const { id, sender, to, reply_to, body } = envelope;
		this.#ready.delete(id);
		this.#kept.delete(id);
		this.#waiting.delete(id);
		this.#journal.set(id, this.#entry(attempt, true, undefined, answer === undefined ? undefined : item));
		this.#handed.set(id, { ...item, handedAt: Date.now() });
		// An answer may wake a run; nothing else may.
		if (how !== "answer") this.#host.unasked.add(id);
		const answers = reply_to === undefined ? undefined : this.#host.asked(reply_to);
		const sentTo = parseAddress(to)?.kind === "conversation" && to !== this.#host.address ? to : undefined;
		const text = framed(body, { from: sender.address, project: envelope.project, member: this.#host.member, answers, sentTo, answered: answer });
		this.#host.entering(envelope, how, answer !== undefined);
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

	/** The run is over. What could not join it is answered as when idle. */
	runEnded(): void {
		this.stepStarted();
		this.#prompted.clear();
		this.#fetching = false;
		for (const item of this.#ready.values()) this.#answer(item);
		this.#ready.clear();
	}

	/** Kept and waiting messages, oldest first. */
	#due(): Item[] {
		return [...this.#kept.values(), ...this.#waiting.values()].sort((a, b) => a.envelope.sent_at - b.envelope.sent_at);
	}

	/**
	 * The person typed. Waiting messages go to omp before this returns, as far as they are here within a moment, so that
	 * they join this prompt; those that arrive later join the run it started. At most {@link MAX_HELD_BYTES} of them.
	 */
	async prompted(): Promise<void> {
		const idle = this.#host.idle();
		await this.settle();
		let bytes = 0;
		for (const { envelope, answer } of this.#due()) {
			const size = Buffer.byteLength(envelope.body) + Buffer.byteLength(answer ?? "");
			if (bytes > 0 && bytes + size > MAX_HELD_BYTES) break;
			bytes += size;
			this.#prompted.add(envelope.id);
		}
		if (bytes < MAX_HELD_BYTES && (this.#held > 0 || idle)) {
			const answered = Promise.withResolvers<void>();
			this.#pong = answered.resolve;
			if (this.#host.send({ t: "take_held", max_bytes: MAX_HELD_BYTES - bytes })) {
				this.#fetching = true;
				await Promise.race([answered.promise, Bun.sleep(PROMPT_WAIT_MS)]);
			}
		}
		await this.handWaiting();
	}

	/** Call only while a run of the person's own is about to start or going on. */
	async handWaiting(): Promise<void> {
		for (const item of this.#due()) if (this.#prompted.delete(item.envelope.id)) await this.#hand(item, "prompt");
	}

	/** The relay answered everything asked before the last heartbeat. */
	pong(): void {
		this.#pong?.();
		this.#pong = undefined;
	}

	/**
	 * Compares what omp accepted with what it kept: only the latter was read for certain. One that was taken for lost and
	 * showed up after all no longer waits.
	 */
	async settle(): Promise<void> {
		if (this.#handed.size + this.#kept.size + this.#waiting.size === 0) return;
		const recorded = this.#host.recorded();
		const seen = [...this.#handed.values(), ...this.#due()].filter(({ envelope }) => recorded.has(envelope.id));
		if (seen.length > 0) await this.#host.persist();
		for (const { envelope, attempt } of seen) {
			this.#handed.delete(envelope.id);
			this.#kept.delete(envelope.id);
			this.#waiting.delete(envelope.id);
			this.#journal.set(envelope.id, this.#entry(attempt, true, "recorded"));
			this.#ack(envelope.id, attempt, "recorded");
		}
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
	}

	/** After a new connection: what became of everything this machine had taken. */
	reconcile(open: { delivery: string; attempt: number }[]): void {
		for (const { delivery, attempt } of open) {
			if (this.#taking.has(delivery)) continue;
			const verdict = this.#journal.verdict(delivery);
			if (verdict === "busy") continue;
			if (this.#tracked(delivery)) this.#ack(delivery, attempt, verdict === "side_answered" ? verdict : "queued");
			else this.#ack(delivery, attempt, verdict);
		}
	}

	/**
	 * The conversation is left. What omp never got and nobody answered goes back at once, while there is still a
	 * connection; what was answered stays in the journal for this conversation; for the rest the session file tells later,
	 * whichever omp of this machine asks.
	 */
	close(): void {
		this.#left.abort();
		for (const { envelope, attempt } of [...this.#waiting.values(), ...this.#answering.values(), ...this.#ready.values()]) this.#ack(envelope.id, attempt, "released");
		this.#waiting.clear();
		this.#answering.clear();
		this.#ready.clear();
		this.#kept.clear();
		this.#handed.clear();
		this.#parked.clear();
	}

	#ack(delivery: string, attempt: number, state: AckState, reason?: Reason): void {
		this.#host.send({ t: "ack", delivery, attempt, state, reason });
	}

	#entry(attempt: number, handed: boolean, done?: JournalEntry["done"], kept?: Item): Omit<JournalEntry, "pid" | "started"> {
		const { sessionId, sessionFile } = this.#host;
		return {
			attempt,
			sessionId,
			handed,
			...(sessionFile ? { sessionFile } : {}),
			...(done ? { done } : {}),
			...(kept?.answer === undefined ? {} : { kept: { envelope: kept.envelope, answer: kept.answer } }),
		};
	}
}

/** What the person reads in `/mesh` after "waits"; news and old mail need no reason. */
const BECAUSE: Partial<Record<Reason, string>> = {
	limit: "because of the limit on messages between agents",
	held_conversation: "because this conversation does not answer by itself",
};

/**
 * Someone else's text as the person's terminal shows it: nothing that could move the cursor, change colours or turn the
 * reading order, and only so much of it, saying how much is left out.
 */
function shown(text: string, max: number): string {
	const plain = text.replace(/\r\n?|\t/g, found => (found === "\t" ? " " : "\n")).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
	return plain.length <= max ? plain : `${plain.slice(0, max).toWellFormed()}… [shortened: ${plain.length - max} more characters]`;
}
