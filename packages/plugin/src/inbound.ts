/**
 * Incoming messages of one conversation. A message is offered, taken, granted; only then is its text here. What may happen
 * to it is decided from the offer alone, before any text is seen:
 *
 * - the answer to an open question of this conversation enters it, and may wake it;
 * - any other message is answered in a side turn that has no tools;
 * - what neither applies to waits, and enters with the person's next prompt.
 */
import { type ClientFrame, type ClientFrameOf, type Envelope, MAX_HELD_BYTES, MAX_HOPS, MAX_RUN_AGE_MS, parseAddress, type Reason, type RelayFrameOf, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS, verifyStatement } from "@omp-mesh/protocol";
import type { Journal, JournalEntry } from "./journal";
import { NOTED, questionPrompt } from "./wording";

type Offer = RelayFrameOf<"offer">;
type Grant = RelayFrameOf<"grant">;
type AckState = ClientFrameOf<"ack">["state"];
type Lane = "answer" | "side" | "wait";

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
	/** This conversation's address once the relay gave one. */
	readonly address: string | undefined;
	trusts(key: string): boolean;
	deviceKey(device: string): string | undefined;
	send(frame: ClientFrame): boolean;
	/** The address a question of this conversation went to, while it is unanswered. */
	asked(id: string): string | undefined;
	/** Why this conversation must not answer by itself. */
	silent(): Reason | undefined;
	idle(): boolean;
	/** Gives the text to omp as a message from a teammate. */
	hand(envelope: Envelope, note: string | undefined): Promise<void>;
	queued(from: string): boolean;
	recorded(): ReadonlySet<string>;
	persist(): Promise<void>;
	sideTurn(prompt: string): Promise<string>;
	/** Sends a side turn's answer; rejects when it must not or cannot leave. */
	reply(to: Envelope, text: string): Promise<void>;
	/** A message became part of the conversation. */
	entered(envelope: Envelope): void;
	/** Tells the person. */
	notice(text: string): void;
}

interface Item {
	envelope: Envelope;
	attempt: number;
	handedAt?: number;
}

export class Inbound {
	readonly #host: InboundHost;
	readonly #journal: Journal;
	readonly #taking = new Map<string, { lane: Lane; at: number }>();
	/** Granted, not yet given to omp. */
	readonly #waiting = new Map<string, Item>();
	/** Given to omp, not yet seen in the session. */
	readonly #handed = new Map<string, Item>();
	readonly #runs: { at: number; member: string }[] = [];
	#held = 0;
	#sides: Promise<void> = Promise.resolve();
	#pong: (() => void) | undefined;

	constructor(host: InboundHost, journal: Journal) {
		this.#host = host;
		this.#journal = journal;
	}

	/** Messages that wait for the person, here or at the relay. */
	get waiting(): number {
		return this.#waiting.size + this.#held;
	}

	offer(offer: Offer): void {
		const { delivery, attempt } = offer;
		if (offer.sender.member !== this.#host.member) return this.#ack(delivery, attempt, "refused", "own_devices_only");
		const done = this.#journal.get(delivery)?.done;
		if (done) return this.#ack(delivery, attempt, done);
		const lane = this.#lane(offer);
		if (lane === "wait") {
			this.#held++;
			this.#host.notice(`A message from ${offer.sender.address} waits. It comes with your next prompt.`);
			return this.#ack(delivery, attempt, "held", this.#host.silent() ?? "waiting");
		}
		this.#taking.set(delivery, { lane, at: Date.now() });
		this.#host.send({ t: "take", delivery, attempt, run: offer.kind === "message" });
	}

	#lane(offer: Offer): Lane {
		const answers = offer.reply_to !== undefined && this.#host.asked(offer.reply_to) !== undefined;
		// Progress is for whoever is at work on it; an idle conversation is not woken for it.
		if (offer.kind === "progress") return answers && !this.#host.idle() ? "answer" : "wait";
		if (offer.hops > MAX_HOPS || offer.age_s * 1000 > MAX_RUN_AGE_MS || !this.#withinBudget(offer.sender.member)) return "wait";
		if (answers) return "answer";
		return this.#host.silent() ? "wait" : "side";
	}

	/** The relay counts for all of the person's machines; this count holds even if the relay does not. */
	#withinBudget(member: string): boolean {
		const now = Date.now();
		while (this.#runs.length > 0 && now - this.#runs[0].at > RUNS_TOTAL_WINDOW_MS) this.#runs.shift();
		return this.#runs.length < RUNS_TOTAL && this.#runs.filter(run => run.member === member && now - run.at < RUNS_PER_SENDER_WINDOW_MS).length < RUNS_PER_SENDER;
	}

	grant({ delivery, attempt, envelope, may_run }: Grant): void {
		const taking = this.#taking.get(delivery);
		this.#taking.delete(delivery);
		if (envelope.id !== delivery || !this.#genuine(envelope)) {
			this.#journal.set(delivery, this.#entry(attempt, false, "refused"));
			this.#host.notice(`A message that claims to be from ${envelope.sender.address} was refused: it is not signed by a machine you added.`);
			return this.#ack(delivery, attempt, "refused", "untrusted");
		}
		if (taking && Date.now() - taking.at > GRANT_MS) return this.#ack(delivery, attempt, "released");
		this.#journal.set(delivery, this.#entry(attempt, false));
		const item: Item = { envelope, attempt };
		// The relay says how old a message is; the signed time is what a relay cannot change.
		const stale = Date.now() - envelope.sent_at > MAX_RUN_AGE_MS;
		if (!taking || taking.lane === "wait" || !this.#mayRun(envelope, may_run) || stale) {
			this.#waiting.set(delivery, item);
			return;
		}
		if (envelope.kind === "message") this.#runs.push({ at: Date.now(), member: envelope.sender.member });
		if (taking.lane === "answer") void this.#hand(item);
		else this.#sides = this.#sides.then(() => this.#side(item));
	}

	#mayRun(envelope: Envelope, granted: boolean): boolean {
		return granted || (envelope.kind === "progress" && !this.#host.idle());
	}

	gone(delivery: string): void {
		if (this.#taking.delete(delivery)) this.#held++;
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

	async #side(item: Item): Promise<void> {
		const { envelope, attempt } = item;
		if (this.#host.silent()) {
			this.#waiting.set(envelope.id, item);
			return;
		}
		try {
			const answer = (await this.#host.sideTurn(questionPrompt(envelope.sender.address, envelope.body))).trim();
			// Read or silent since: a held conversation answers nothing, whatever it has already written.
			if (answer !== "" && answer !== NOTED && !this.#host.silent()) {
				await this.#host.reply(envelope, answer);
				this.#journal.set(envelope.id, this.#entry(attempt, true, "answered"));
				this.#ack(envelope.id, attempt, "answered");
				this.#host.notice(`Answered ${envelope.sender.address}: ${firstLine(envelope.body)}`);
				return;
			}
		} catch {
			// No model, no connection, or an answer that must not leave: the person sees the question instead.
		}
		this.#waiting.set(envelope.id, item);
		this.#host.notice(`A message from ${envelope.sender.address} waits. It comes with your next prompt.`);
	}

	async #hand(item: Item): Promise<void> {
		const { envelope, attempt } = item;
		this.#waiting.delete(envelope.id);
		this.#journal.set(envelope.id, this.#entry(attempt, true));
		this.#handed.set(envelope.id, { ...item, handedAt: Date.now() });
		const target = parseAddress(envelope.to);
		const moved = target?.kind === "conversation" && envelope.to !== this.#host.address;
		this.#host.entered(envelope);
		await this.#host.hand(envelope, moved ? `(Sent to an earlier conversation, ${envelope.to}.)` : undefined);
		await this.settle();
	}

	/**
	 * The person typed. Waiting messages go to omp before this returns, as far as they are here within a moment, so that
	 * they join this prompt; those that arrive later join the run it started.
	 */
	async prompted(): Promise<void> {
		const idle = this.#host.idle();
		if (this.#held > 0 || idle) {
			const answered = Promise.withResolvers<void>();
			this.#pong = answered.resolve;
			if (this.#host.send({ t: "take_held", max_bytes: MAX_HELD_BYTES })) {
				this.#held = 0;
				await Promise.race([answered.promise, Bun.sleep(PROMPT_WAIT_MS)]);
			}
		}
		await this.handWaiting();
	}

	/** Call only while a run of the person's own is about to start or going on. */
	async handWaiting(): Promise<void> {
		for (const item of [...this.#waiting.values()]) await this.#hand(item);
	}

	/** The relay answered everything asked before the last heartbeat. */
	pong(): void {
		this.#pong?.();
		this.#pong = undefined;
	}

	/** Compares what omp accepted with what it kept: only the latter was read for certain. */
	async settle(): Promise<void> {
		if (this.#handed.size === 0) return;
		const recorded = this.#host.recorded();
		const seen = [...this.#handed.values()].filter(({ envelope }) => recorded.has(envelope.id));
		if (seen.length > 0) await this.#host.persist();
		for (const { envelope, attempt } of seen) {
			this.#handed.delete(envelope.id);
			this.#journal.set(envelope.id, this.#entry(attempt, true, "recorded"));
			this.#ack(envelope.id, attempt, "recorded");
		}
		for (const item of [...this.#handed.values()]) {
			// A rewind or a cleared context empties omp's queue without a word.
			const lost = this.#host.idle() && Date.now() - (item.handedAt ?? 0) > SHOW_MS && !this.#host.queued(item.envelope.sender.address);
			if (!lost) continue;
			this.#handed.delete(item.envelope.id);
			this.#waiting.set(item.envelope.id, item);
		}
	}

	/** After a new connection: what became of everything this machine had taken. */
	reconcile(open: { delivery: string; attempt: number }[]): void {
		this.#taking.clear();
		this.#held = 0;
		for (const { delivery, attempt } of open) {
			const verdict = this.#journal.verdict(delivery);
			if (verdict === "busy") continue;
			if (verdict !== "mine") this.#ack(delivery, attempt, verdict);
			else if (this.#waiting.has(delivery) || this.#handed.has(delivery)) this.#ack(delivery, attempt, "queued");
			else this.#ack(delivery, attempt, "released");
		}
	}

	/** The conversation ends here: what was not given to omp goes back, what was is settled by its session file later. */
	async close(): Promise<void> {
		await this.settle();
		for (const { envelope, attempt } of this.#waiting.values()) this.#ack(envelope.id, attempt, "released");
		this.#waiting.clear();
		this.#handed.clear();
	}

	#ack(delivery: string, attempt: number, state: AckState, reason?: Reason): void {
		this.#host.send({ t: "ack", delivery, attempt, state, reason });
	}

	#entry(attempt: number, handed: boolean, done?: JournalEntry["done"]): Omit<JournalEntry, "pid" | "started"> {
		const { sessionId, sessionFile } = this.#host;
		return { attempt, sessionId, handed, ...(sessionFile ? { sessionFile } : {}), ...(done ? { done } : {}) };
	}
}

function firstLine(text: string): string {
	const line = text.split("\n", 1)[0];
	// Shown on the person's terminal, so nothing that could move the cursor or change colours.
	const plain = line.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
	return plain.length > 80 ? `${plain.slice(0, 79)}…` : plain;
}
