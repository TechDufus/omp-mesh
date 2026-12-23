/** The mesh side of the conversation omp shows right now: which relay it has, who it can reach, and what it sends. */
import { dirname, join, resolve } from "node:path";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { detectPastedSecrets } from "@oh-my-pi/pi-coding-agent/secrets/detect";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	agentKey,
	type DeliveryState,
	type Envelope,
	type ErrorCode,
	fitsFrame,
	isBranch,
	isUuid,
	type Issue,
	MAX_BODY_BYTES,
	type MeshDevice,
	newSecret,
	formatCode,
	parseAddress,
	type Peer,
	type Reason,
	type RelayFrame,
	type RelayFrameOf,
	RETRY_MS,
	type SendEnvelope,
	signStatement,
	type UsageMode,
} from "@omp-mesh/protocol";
import { askOwners, catchUp, currentEnv, decide, inheritedRecord } from "./binding";
import { RelayStore } from "./config";
import { type HoldScope, sshOrigin } from "./hold";
import { Inbound, type InboundHost, type Pending, Unasked } from "./inbound";
import { Journal } from "./journal";
import { Link, type LinkState } from "./link";
import { type LocalSession, LocalSessions } from "./local";
import { Meter, SIDE_PURPOSE, type Target } from "./meter";
import { BATCH_MS, Courier, numbersLine, numbersNotice, today } from "./numbers";
import { isTeammate, mainSession, StandIns } from "./peers";
import { PublicRepos } from "./public";
import { type Checkout, checkoutOf, expandHome } from "./repos";
import { type HoldReason, type SessionRecord, Sessions } from "./sessions";
import {
	automaticBody,
	CUT,
	goneText,
	issueOf,
	NOT_CONNECTED,
	neverAnsweredText,
	notSentText,
	reachable,
	receiptText,
	refusedText,
	remoteReadText,
	type Roster,
	rosterLine,
	sameIssueText,
	sentText,
	storedText,
	SWITCHED_OFF,
	UNVOUCHED,
	waitsHereText,
} from "./wording";

/** How long a send waits for the relay to say that it stored the message. */
const ACCEPT_MS = 5_000;
const ENTRY = "omp-mesh";
/** The person's own name in an address, as the agent may write it: `me@web-app`, `me@laptop.1`. */
const OWN = "me@";
/** Such an address inside the arguments of a tool call: a path, a command or code. */
const OWN_IN_CALL = /\b(?:agent|history):\/\/(me@[a-z0-9-]+(?:\.[0-9]+)?)/g;
/** An address of a teammate in a `read`. */
const REMOTE_READ = /^\s*(?:agent|history):\/\/([^/?#:\s]+@[^/?#:\s]+)/;

/** What the plugin writes into the conversation itself, so that a resumed or copied one still knows it. */
type Note = { record: SessionRecord } | { asked: string; to: string; by: string } | { answered: string };

interface Sending {
	envelope: SendEnvelope;
	/** Written without the person having typed since the message it answers arrived. */
	auto: boolean;
	/** The address as the agent wrote it. */
	written: string;
	firstAt: number;
	/** The send was reported as unanswered; whatever the relay says now is news. */
	late?: boolean;
	settle(result: DeliveryState | { code: ErrorCode; retry_after_ms?: number } | "silent"): void;
}

const HOLD_WORDS: Record<HoldReason["kind"], string> = {
	repository: "read a repository that is not part of this relay",
	push: "read a checkout whose push address is outside this relay",
	url: "read something from outside this relay",
	transcript: "read another conversation that is not part of this relay",
	memory: "can recall memory from other projects",
	file: "read a private file",
	unknown: "may have read something from outside this relay",
};

export class Mesh {
	#pi: ExtensionAPI | undefined;
	readonly #root: string;
	readonly sessions: Sessions;
	readonly locals: LocalSessions;
	readonly publicRepos: PublicRepos;
	readonly #standIns = new StandIns((address, message) => this.#send(address, message));
	/** For the life of the process: a guard against runs must not end with a connection or a `/mesh leave`. */
	readonly #unasked = new Unasked();
	/** When each relay was last asked for projects added since; this omp's own looks, not an earlier one's. */
	readonly #askedRelays = new Map<string, number>();

	/** Changes with every conversation; work started for an earlier one stops when it notices. */
	#turn = 0;
	#ready: Promise<void> = Promise.resolve();
	#ctx: ExtensionContext | undefined;
	#sessionId = "";
	#record: SessionRecord = { relay: null };
	#checkout: Checkout | undefined;
	/** Where the agent last changed a file, and the last checkout of this conversation's projects that it did so in. */
	#edited: string | undefined;
	#work: Checkout | undefined;
	/** The issue others see this conversation on, and the conversations it was said of that they are on it too. */
	#issue: Issue | undefined;
	readonly #sameIssue = new Set<string>();
	#store: RelayStore | undefined;
	#link: Link | undefined;
	#inbound: Inbound | undefined;
	#opened = false;
	#address: string | undefined;
	#joined: string[] = [];
	#projects: string[] = [];
	#peers = new Map<string, Peer[]>();
	#devices: MeshDevice[] = [];
	/** False while the relay waits for another of the person's machines to vouch for this one. */
	#vouched = true;
	#landed: { items: RelayFrameOf<"landed">["items"]; at: number } = { items: [], at: 0 };

	/** Open questions of this conversation: message id to the address it went to. */
	readonly #asked = new Map<string, string>();
	/** Those of them whose message or answer waits for a person. */
	readonly #held = new Set<string>();
	/** Those of them whose conversation was connected when last looked. */
	readonly #there = new Set<string>();
	/**
	 * Addresses this run sent an answer to. It asks nothing by the plugin's count, but omp's `wait` counts every message
	 * as one to be answered, and more may well follow: it waits for them like for an answer.
	 */
	readonly #followUps = new Set<string>();
	/** Answers this conversation sent, to hear what became of them: message id to address. */
	readonly #replies = new Map<string, string>();
	/** `me@…` addresses the agent has used, each an agent of omp's for as long as the address it stands for is. */
	readonly #aliases = new Set<string>();
	/** Messages in this conversation that expect an answer: sender to message id. */
	readonly #owed = new Map<string, Envelope>();
	readonly #sending = new Map<string, Sending>();
	readonly #sent = new Map<string, { to: string; text: string }>();
	#asking = false;
	/** Said once that something failed; saying it every time would bury the session. */
	#troubled = false;
	#facts: string[] = [];
	#told = "";
	/** The line about waiting messages now drawn above the composer. */
	#widget: string | undefined;
	#typedAt: number | undefined;
	/** omp still counts as streaming for a while after a run's last step; nothing can join it then. */
	#runOver = false;
	/** Hops of the message that caused what the agent does now; undefined after a person typed. */
	#cause: number | undefined;
	#code: PromiseWithResolvers<{ id: string; secret: string }> | undefined;
	/** For the life of the process, like what omp journals. */
	readonly meter = new Meter(
		() => this.#counting(),
		error => this.#failed(error),
	);
	#courier: Courier | undefined;
	/** Whether this connection's relay asked for numbers. */
	#wanted = false;
	/** What the other processes and threads of this omp were last told, to write it only when it changes. */
	#published: string | undefined;

	constructor(agentDir: string) {
		this.#root = join(agentDir, "omp-mesh");
		this.sessions = new Sessions(join(this.#root, "sessions.json"));
		this.locals = new LocalSessions(join(this.#root, "live"));
		this.publicRepos = new PublicRepos({ file: join(this.#root, "public.json") });
	}

	get root(): string {
		return this.#root;
	}
	/** Settles once it is known which relay the conversation has. Guards wait for it, so nothing slips by at the start. */
	get ready(): Promise<void> {
		return this.#ready;
	}
	get record(): SessionRecord {
		return this.#record;
	}
	get store(): RelayStore | undefined {
		return this.#store;
	}
	get linkState(): LinkState | undefined {
		return this.#link?.state;
	}
	get vouched(): boolean {
		return this.#vouched;
	}
	get waiting(): number {
		return this.#inbound?.waiting ?? 0;
	}
	/** Who sent those of them that were answered in the person's name. */
	get answered(): string[] {
		return this.#inbound?.answered ?? [];
	}
	/** Messages that wait in this conversation for the next prompt, with what was answered in the person's name. */
	pending(): Pending[] {
		return this.#inbound?.pending() ?? [];
	}
	get address(): string | undefined {
		return this.#address;
	}
	get linkProblem(): string | undefined {
		return this.#link?.problem;
	}

	/**
	 * Starts over for the conversation omp shows now. `left`: how the one before it ends. `unused`: nothing was said in this
	 * one yet, so what was decided about it before does not count.
	 */
	bind(pi: ExtensionAPI, ctx: ExtensionContext, { left = "bye", unused = false }: { left?: "bye" | "retire"; unused?: boolean } = {}): void {
		const { answered } = this;
		const before = this.#sessionId;
		this.#leave(left);
		this.#pi = pi;
		const turn = ++this.#turn;
		this.#ctx = ctx;
		this.#opened = true;
		this.#sessionId = ctx.sessionManager.getSessionId();
		// A fork shows the same chat, but what was to enter it goes to the original.
		if (answered.length > 0 && before !== this.#sessionId) {
			this.notice(`omp-mesh: ${answered.length} message(s) answered in your name, from ${[...new Set(answered)].join(", ")}, stay with the conversation before this one. Resume it to read them.`);
		}
		// What the conversation journaled before it was bound to a relay here is not that relay's to count.
		this.meter.baseline(ctx);
		if (unused) this.sessions.forget(this.#sessionId);
		this.#ready = this.#bind(ctx, turn, unused).catch(error => {
			// Without knowing what the conversation may do, it does nothing, and every guard stays up.
			this.#record = { relay: this.sessions.get(this.#sessionId)?.relay ?? null, mesh: true, held: { kind: "unknown", what: "omp-mesh could not start" } };
			this.notice(`omp-mesh is off here: ${error instanceof Error ? error.message : "it could not start"}`, "warning");
		});
	}

	/**
	 * On a worker thread, where omp puts subagents when there are many, there is no conversation of its own: the guards
	 * there follow the main thread's through the files both can read. Nobody can be asked there, so what would ask is refused.
	 */
	follow(): LocalSession | undefined {
		const own = this.locals.get(process.pid);
		this.#sessionId = own?.sessionId ?? "";
		this.#record = own ? (this.sessions.get(own.sessionId) ?? { relay: own.relay }) : { relay: null };
		if (this.#store?.settings.key !== this.#record.relay) {
			this.#store = this.#record.relay === null ? undefined : RelayStore.all(this.#root, () => {}).find(store => store.settings.key === this.#record.relay);
		}
		return own;
	}

	/** Where numbers go now; undefined when nothing is to be counted. */
	#counting(): Target | undefined {
		if (Bun.isMainThread) {
			this.#heed();
			return this.#counted();
		}
		// A thread has no conversation of its own: it goes by what the main thread last published.
		const count = this.follow()?.count;
		return count && this.#store && !this.#record.held ? { dir: this.#store.dir, ...count } : undefined;
	}

	/**
	 * Only of a conversation of a project of the relay, only while it is not held, and only after the person was told. A
	 * relay that is away is counted for; one that does not let this machine in is not.
	 */
	#counted(): Target | undefined {
		const store = this.#store;
		const state = this.#link?.state;
		if (!store?.settings.numbers?.on || this.#record.held || (state !== "up" && state !== "down" && state !== "connecting")) return undefined;
		const projects = this.#joined.length > 0 ? this.#joined : this.#projects;
		return projects.length > 0 ? { dir: store.dir, projects, caused: this.meter.caused } : undefined;
	}

	/** `mode`: how the relay of this connection keeps numbers; undefined when it wants none. */
	#tellNumbers(mode: UsageMode | undefined): void {
		const store = this.#store;
		if (!store) return;
		// What was journaled and timed while nothing was counted stays so.
		if (!store.settings.numbers?.on) {
			if (this.#ctx) this.meter.baseline(this.#ctx);
			this.meter.tick();
		}
		let tell = false;
		store.update(now => {
			const told = now.numbers?.told;
			if (!mode) return told ? { numbers: { told, on: false } } : {};
			tell = told !== mode && this.#ctx?.hasUI === true;
			if (tell || told === mode) return { numbers: { told: mode, on: true } };
			return told ? { numbers: { told, on: false } } : {};
		});
		if (tell && mode) this.notice(numbersNotice(store.label, mode));
	}

	/** Sends what is frozen, of this omp and of any that left it behind. */
	#sendNumbers(): void {
		if (this.#wanted && this.#link?.state === "up") this.#courier?.flush();
	}

	/** What `/mesh` says of the numbers: that they are recorded, and today's of this machine. */
	numbers(): string | undefined {
		const store = this.#store;
		const numbers = store?.settings.numbers;
		return store && numbers?.on ? numbersLine(numbers.told, today(store.dir), this.#record.held !== undefined) : undefined;
	}

	/** Takes over a hold that a subagent on another thread found. */
	#heed(): void {
		const found = this.sessions.get(this.#sessionId)?.held;
		if (found && !this.#record.held) this.hold(found);
	}

	/** Closes everything of the conversation, before anything of the next one exists. */
	#leave(farewell: "bye" | "retire"): void {
		this.#inbound?.close();
		// Sent without waiting: what the relay does not confirm stays in its file for the next omp.
		this.meter.tick();
		this.meter.tally.freeze();
		this.#sendNumbers();
		this.meter.reset();
		this.#courier = undefined;
		this.#wanted = false;
		this.#link?.stop(farewell);
		this.#standIns.clear();
		for (const sending of this.#sending.values()) sending.settle("silent");
		this.#sending.clear();
		this.#sent.clear();
		this.#asked.clear();
		this.#held.clear();
		this.#there.clear();
		this.#followUps.clear();
		this.#replies.clear();
		this.#aliases.clear();
		this.#owed.clear();
		this.#peers.clear();
		this.#devices = [];
		this.#vouched = true;
		this.#landed = { items: [], at: 0 };
		this.#facts = [];
		this.#told = "";
		this.#cause = undefined;
		this.#typedAt = undefined;
		this.#runOver = false;
		this.#joined = [];
		this.#projects = [];
		this.#address = undefined;
		this.#checkout = undefined;
		this.#edited = undefined;
		this.#work = undefined;
		this.#issue = undefined;
		this.#sameIssue.clear();
		this.#link = undefined;
		this.#inbound = undefined;
		this.#store = undefined;
		this.#record = { relay: null };
		this.#showWaiting();
	}

	close(farewell: "bye" | "retire"): void {
		this.#turn++;
		this.#leave(farewell);
		this.locals.withdraw();
		this.#published = undefined;
	}

	/** Forgets the relay. The conversation still holds what it heard there, so its guards stay as they were. */
	leaveRelay(): void {
		const store = this.#store;
		const record = this.#record;
		this.#turn++;
		this.#leave("retire");
		this.#record = record;
		store?.forget();
		this.#showStatus();
	}

	async #bind(ctx: ExtensionContext, turn: number, unused: boolean): Promise<void> {
		const { sessionManager } = ctx;
		const entries = sessionManager.getEntries();
		this.#typedAt = lastTyped(entries);
		const notes = entries.flatMap(entry => (entry.type === "custom" && entry.customType === ENTRY ? [entry.data as Note] : []));
		const noted = notes.findLast((note): note is { record: SessionRecord } => "record" in note)?.record;
		for (const note of notes) {
			// A copy of the conversation did not ask what the original did: the relay would not know it.
			if ("asked" in note && note.by === this.#sessionId) this.#asked.set(note.asked, note.to);
			if ("answered" in note) this.#asked.delete(note.answered);
		}
		const stores = RelayStore.all(this.#root, key => this.notice(`omp-mesh: the settings of relay ${key.slice(0, 8)} are damaged; join it again with /mesh connect.`, "warning"));
		const cwd = sessionManager.getCwd();
		const checkout = await checkoutOf(cwd);
		if (turn !== this.#turn) return;
		this.#checkout = checkout;

		const parentSession = sessionManager.getHeader()?.parentSession;
		const own = this.sessions.get(this.#sessionId) ?? (unused ? undefined : noted);
		const past = { sessionId: this.#sessionId, parentSession, sessions: this.sessions, hasHistory: entries.some(entry => entry.type === "message") };
		let record = inheritedRecord({ ...past, own });
		if (record && own && parentSession) {
			// A copy can be older than what is known about the original by now.
			const parent = inheritedRecord(past);
			record = { ...record, held: record.held ?? parent?.held, mesh: record.mesh || parent?.mesh };
		}
		if (!record && stores.length > 0) {
			record = await this.#decide(cwd, checkout, stores, turn);
			if (turn !== this.#turn) return;
		}
		// Without any relay there is nothing to remember: joining one later makes the next conversation the first to count.
		this.#record = record ?? { relay: null };
		if (record) this.#save();
		this.#publishLocal();
		const store = stores.find(one => one.settings.key === this.#record.relay);
		if (store && this.#here(store)) await this.#connect(store, turn);
		this.#showStatus();
	}

	async #decide(cwd: string, checkout: Checkout | undefined, stores: RelayStore[], turn: number): Promise<SessionRecord> {
		const env = currentEnv();
		await catchUp(stores, checkout, env, (title, message) => this.#confirm(title, message), this.#askedRelays);
		const relays = stores.map(store => store.scope());
		const input = { cwd, relays, publicRepos: this.publicRepos, env };
		const approved = (relay: string, root: string) => stores.some(store => store.settings.key === relay && store.settings.checkouts[root] === true);
		let decision = await decide({ ...input, approved });
		if (decision.relay === null && decision.ask && turn === this.#turn) {
			const { ask } = decision;
			const root = ask.checkout.root;
			for (const relay of ask.relays) {
				const store = stores.find(one => one.settings.key === relay.key);
				if (!store || store.settings.checkouts[root] === false) continue;
				const yes = await this.#confirm("Connect this folder to the mesh?", `${ask.why}\n\nConnect it to ${relay.label}? What this conversation knows can then be asked about by the people on that relay.`);
				if (yes === undefined) break;
				store.update(now => ({ checkouts: { ...now.checkouts, [root]: yes } }));
				if (yes) {
					decision = await decide({ ...input, approved });
					break;
				}
			}
		}
		if (decision.relay === null) return { relay: null };
		const memory = await this.#ctx?.memory?.status().catch(() => undefined);
		const shared = memory && memory.backend !== "off" && !(await this.memoryIsLocal());
		return { relay: decision.relay, ...(shared ? { held: { kind: "memory", what: memory.backend } } : {}) };
	}

	/** Whether what omp remembers stays within one project folder. */
	async memoryIsLocal(): Promise<boolean> {
		const status = await this.#ctx?.memory?.status().catch(() => undefined);
		if (!status) return true;
		if (status.backend === "mnemopi") return status.scope === "per-project";
		return status.backend !== "hindsight";
	}

	/** A pinned relay exists only in its own profile and daemon directory. */
	#here({ settings }: RelayStore): boolean {
		const env = currentEnv();
		return (!settings.profile || settings.profile === env.profile) && (!settings.daemonDir || settings.daemonDir === env.daemonDir);
	}

	/** `released`: the person just lifted the hold; otherwise one that another thread found stays. */
	#save(released = false): void {
		const found = released ? undefined : this.sessions.get(this.#sessionId)?.held;
		if (found && !this.#record.held) this.#record = { ...this.#record, held: found };
		this.sessions.set(this.#sessionId, this.#record);
		this.#note({ record: this.#record });
	}

	#note(note: Note): void {
		this.#pi?.appendEntry(ENTRY, note);
	}

	#publishLocal(): void {
		const to = this.#counted();
		const own = { sessionId: this.#sessionId, relay: this.#record.relay, held: this.#record.held !== undefined, count: to && { projects: to.projects, caused: to.caused } };
		const text = JSON.stringify(own);
		if (text === this.#published) return;
		this.locals.publish(own);
		this.#published = text;
	}

	holdScope(cwd: string): HoldScope | undefined {
		if (!this.#record.relay) return undefined;
		const file = this.#ctx?.sessionManager.getSessionFile();
		return {
			cwd,
			// Without the relay's settings nothing is known to belong to it, so everything private holds.
			repos: this.#store?.scope().repos ?? {},
			allowed: [...(this.#record.allowed ?? []), ...(this.#store?.settings.allowed ?? [])],
			publicRepos: this.publicRepos,
			ownRoots: file ? [file, file.replace(/\.jsonl$/, "")] : [],
			transcriptAllowed: id => {
				const pid = Number(id);
				const other = Number.isSafeInteger(pid) && pid > 0 ? this.locals.get(pid) : undefined;
				const record = other ? { relay: other.relay, held: other.held || undefined } : this.sessions.get(id);
				return id === this.#sessionId || (record !== undefined && record.relay === this.#record.relay && !record.held);
			},
		};
	}

	/** Holds the conversation, and every later copy of it, once it read something this relay has no part in. */
	hold(reason: HoldReason): void {
		const { held, relay } = this.#record;
		if (!relay || held?.kind === "unknown" || (held?.kind === reason.kind && held.what === reason.what)) return;
		if (held) {
			// Allowing the first repository later must not let the second one's text out.
			this.#record = { ...this.#record, held: { kind: "unknown", what: `${held.what} and more` } };
			this.#save();
			return;
		}
		this.#record = { ...this.#record, held: reason };
		this.#save();
		this.#publishLocal();
		this.#publishStatus();
		this.notice(`omp-mesh: this conversation ${HOLD_WORDS[reason.kind]} (${reason.what}). What it sends to others now asks you first.`);
		this.#showStatus();
	}

	/**
	 * Lets text of a held conversation out only when the person has seen it. `ctx` is the one of the event handler that
	 * asks, if it is one: omp stops the handler's clock only for dialogs opened through it.
	 */
	async release(to: string, text: string, ctx = this.#ctx): Promise<boolean> {
		this.#heed();
		const { held } = this.#record;
		if (!held) return true;
		const why = `This conversation ${HOLD_WORDS[held.kind]}: ${held.what}`;
		const store = this.#store;
		const turn = this.#turn;
		// A repository can be allowed on the relay for good; a host read over ssh, for this conversation only.
		const host = held.kind === "url" ? sshOrigin(held.what) : undefined;
		if ((held.kind !== "repository" && !host) || !store || !ctx?.hasUI) return (await this.#confirm(`Send this to ${to}?`, `${why}\n\n${text}`, ctx)) === true;
		const about = host ? `${host} in this conversation` : `${held.what} on this relay`;
		const [once, always, no] = ["Send it", `Send it, and stop asking about ${about}`, "Do not send it"];
		const answer = await ctx.ui.select(`Send this to ${to}? ${why}\n\n${text}`, [once, always, no]);
		if (answer === always) {
			if (!host) store.update(now => ({ allowed: [...new Set([...(now.allowed ?? []), held.what])] }));
			// Something else may have been read, or another conversation opened, while the question was on screen.
			const same = turn === this.#turn && this.#record.held === held && this.sessions.get(this.#sessionId)?.held?.what === held.what;
			if (same) {
				// What omp journaled while it was held is looked at while it still is.
				if (this.#ctx) this.meter.scan(this.#ctx);
				this.meter.tick();
				this.#record = { ...this.#record, held: undefined, ...(host ? { allowed: [...(this.#record.allowed ?? []), host] } : {}) };
				this.#save(true);
				this.#publishLocal();
				this.#publishStatus();
				this.#showStatus();
			}
		}
		return answer === once || answer === always;
	}

	async confirmGate(what: string, call: string, ctx: ExtensionContext): Promise<boolean> {
		return (await this.#confirm(`This ${what}. Allow it?`, `A message from the mesh is part of this conversation.\n\n${call}`, ctx)) === true;
	}

	/** Undefined when there is nobody to ask. */
	async #confirm(title: string, message: string, ctx = this.#ctx): Promise<boolean | undefined> {
		if (!ctx?.hasUI) return undefined;
		return ctx.ui.confirm(title, message);
	}

	/** Work nobody waits for. An error nobody catches would end omp. */
	#later(work: Promise<unknown> | undefined): void {
		work?.catch(error => this.#failed(error));
	}

	#failed(error: unknown): void {
		if (this.#troubled) return;
		this.#troubled = true;
		this.notice(`omp-mesh had a problem and may miss messages here: ${error instanceof Error ? error.message : "unknown"}`, "warning");
	}

	notice(text: string, type: "info" | "warning" = "info"): void {
		if (this.#ctx?.hasUI) this.#ctx.ui.notify(text, type);
	}

	async #connect(store: RelayStore, turn: number): Promise<void> {
		this.#store = store;
		this.#projects = this.#listed(store);
		const { settings } = store;
		const journal = new Journal(store.dir);
		journal.sweep();
		const key = agentKey(settings.key, this.#sessionId);
		const link = new Link(store, {
			hello: () => ({ agentKey: key, projects: this.#projects, opened: this.#opened }),
			frame: frame => {
				if (turn === this.#turn) this.#frame(frame);
			},
			state: state => {
				if (turn === this.#turn) this.#linkChanged(state);
			},
			failed: error => this.#failed(error),
		});
		this.#link = link;
		this.#courier = new Courier(store.dir, frame => link.send(frame));
		this.#inbound = new Inbound(this.#inboundHost(store, link, turn), journal);
		link.start();
	}

	/** The relay's projects that the current folder is a repository of. */
	#listed(store: RelayStore): string[] {
		const repos = store.scope().repos;
		return [...new Set((this.#checkout?.repos ?? []).flatMap(repo => (Object.hasOwn(repos, repo) ? repos[repo] : [])))];
	}

	#linkChanged(state: LinkState): void {
		if (state === "revoked" || state === "version" || state === "untrusted") {
			const problem = this.#link?.problem;
			if (problem) this.notice(`omp-mesh: ${problem}`, "warning");
		}
		if (state === "replaced") this.notice("omp-mesh: this conversation is open in another omp, which has the connection now. Type here to take it back.");
		if (state !== "up") {
			this.#inbound?.disconnected();
			this.#courier?.reset();
			for (const to of [...this.#followUps, ...this.#asked.values()]) this.#standIns.expect(to, "later");
		}
		this.#publishLocal();
		this.#showStatus();
	}

	#frame(frame: RelayFrame): void {
		switch (frame.t) {
			case "welcome": {
				const left = this.#joined.filter(project => !frame.joined.includes(project));
				if (left.length > 0) this.notice(`omp-mesh: you are no longer on ${left.join(", ")}. Its people and messages are not reached from here.`);
				this.#address = frame.address;
				this.#joined = frame.joined;
				this.#vouched = frame.vouched;
				// Only the first connection counts as the person opening the conversation.
				this.#opened = false;
				this.#wanted = frame.usage !== undefined;
				this.#tellNumbers(frame.usage);
				this.#publishLocal();
				this.#inbound?.reconcile(frame.open);
				this.#resend();
				this.#publishStatus();
				this.#syncPeers();
				this.#sendNumbers();
				break;
			}
			case "usage_ok":
				this.#courier?.confirmed(frame.instance, frame.seq);
				break;
			case "devices":
				this.#devices = frame.devices;
				this.#learnDevices(frame.devices);
				break;
			case "catalog":
				if (this.#store) this.#newCatalog(this.#store, frame.payload, frame.sig);
				this.#syncProjects();
				this.#syncPeers();
				break;
			case "presence":
				this.#peers.set(frame.project, frame.peers);
				this.#syncPeers();
				this.#compareIssues();
				break;
			case "accepted":
				this.#sending.get(frame.id)?.settle(frame.state);
				break;
			case "error":
				if (frame.id) {
					this.#courier?.refused(frame.id, frame.code);
					this.#sending.get(frame.id)?.settle({ code: frame.code, retry_after_ms: frame.retry_after_ms });
				}
				else this.#code?.reject(new Error(frame.code === "unvouched" ? UNVOUCHED : frame.code === "rate_limited" ? "you have too many unused codes; they expire within ten minutes" : "the relay refused it"));
				break;
			case "waiting":
				this.#inbound?.held(frame.count);
				this.#showStatus();
				break;
			case "receipt":
				this.#receipt(frame.id, frame.state, frame.reason);
				break;
			case "offer":
				this.#inbound?.offer(frame);
				this.#showStatus();
				break;
			case "grant":
				this.#inbound?.grant(frame);
				break;
			case "gone":
				this.#inbound?.gone(frame.delivery);
				break;
			case "landed":
				this.#landed = { items: frame.items, at: Date.now() };
				break;
			case "code":
				this.#code?.resolve(frame);
				break;
			case "pong":
				this.#inbound?.pong();
				break;
		}
	}

	#newCatalog(store: RelayStore, payload: string, sig: string): void {
		const listed = this.#listed(store).length > 0;
		if (!store.setCatalog(payload, sig)) return this.#failed(new Error("the relay sent a list of projects it did not sign"));
		if (listed && this.#listed(store).length === 0) {
			this.notice(`omp-mesh: ${store.label} no longer lists this repository. This conversation stays connected until /new; what it reads here is now treated as outside the relay.`);
		}
	}

	#learnDevices(devices: MeshDevice[]): void {
		const store = this.#store;
		if (!store) return;
		const { certify, added } = store.learnDevices(devices);
		for (const about of certify) this.#link?.send({ t: "certify", ...store.certify(about) });
		// If the person did not add it, someone has one of their machines or codes.
		if (added.length > 0) this.notice(`omp-mesh: ${added.join(", ")} can now act as you on this relay. Not you? Have whoever runs the relay remove it.`, "warning");
	}

	/** Every fifteen seconds, and whenever something others can see changed. */
	heartbeat(): void {
		this.#link?.check();
		this.#giveUp();
		// Titles, recaps and other calls between runs are journaled without an event.
		if (this.#ctx) this.meter.scan(this.#ctx);
		this.meter.tick();
		this.meter.tally.freeze(BATCH_MS);
		this.#sendNumbers();
		this.#later(this.#inbound?.settle());
		this.#later(this.#look());
	}

	/** The agent is about to change these files: the checkout they are in is the one it works in. */
	worksOn(files: readonly string[], cwd: string): void {
		const file = files.findLast(one => !/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(one));
		if (file === undefined || !this.#store) return;
		const dir = dirname(resolve(cwd, expandHome(file)));
		if (dir === this.#edited) return;
		this.#edited = dir;
		this.#later(this.#look());
	}

	/** Whether a checkout belongs to this conversation's projects: nothing in it is from anywhere the folder omp is open in is not. */
	#serves({ unclear, repos }: Checkout): boolean {
		const listed = this.#store?.scope().repos ?? {};
		const ours = (repo: string) => Object.hasOwn(listed, repo) && listed[repo].some(project => this.#projects.includes(project));
		return !unclear && repos.some(ours) && repos.every(repo => ours(repo) || this.#checkout?.repos.includes(repo));
	}

	/**
	 * The issue of another checkout the agent works in. Its branch stays here: free text comes only from the folder that
	 * was connected.
	 */
	#issueElsewhere(): Issue | undefined {
		const work = this.#work;
		if (!work?.branch || work.root === this.#checkout?.root || this.#record.held) return undefined;
		const repo = work.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		return repo === undefined ? undefined : issueOf(work.branch, repo);
	}

	/** The folder can change without an event, and the branch always does. */
	async #look(): Promise<void> {
		const turn = this.#turn;
		const cwd = this.#ctx?.sessionManager.getCwd();
		if (!cwd || !this.#store) return;
		const last = this.#work?.root;
		const [checkout, edited, again] = await Promise.all([cwd, this.#edited, last].map(async one => (one === undefined ? undefined : checkoutOf(one))));
		if (turn !== this.#turn) return;
		this.#checkout = checkout;
		this.#syncProjects();
		// A note elsewhere, or a change in some other repository, does not end the work in the checkout before it.
		this.#work = [edited, again?.root === last ? again : undefined].find(one => one !== undefined && this.#serves(one));
		this.#publishStatus();
	}

	#syncProjects(): void {
		if (!this.#store) return;
		const names = this.#listed(this.#store);
		// Outside every project the conversation keeps the ones it had: it still knows what it knew.
		if (names.length === 0 || names.join() === this.#projects.join()) return;
		this.#projects = names;
		this.#link?.send({ t: "projects", names });
		this.#publishLocal();
	}

	#publishStatus(): void {
		this.#heed();
		const state = mainSession()?.isStreaming ? "busy" : "idle";
		const typed_ago_s = this.#typedAt === undefined ? undefined : Math.max(0, Math.floor((Date.now() - this.#typedAt) / 1000));
		const branch = this.#checkout?.branch;
		const repo = this.#checkout?.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		// A branch is free text an agent can choose, so a held conversation publishes none. Nor is it what the agent works on
		// while that is in another checkout, whether or not the branch there names an issue.
		const shown = branch && repo && !this.#record.held && isBranch(branch) && (!this.#work || this.#work.root === this.#checkout?.root);
		const elsewhere = this.#issueElsewhere();
		const work: { branch?: string; issue?: Issue } = elsewhere ? { issue: elsewhere } : shown ? { branch, issue: issueOf(branch, repo) } : {};
		this.#link?.send({ t: "status", state, typed_ago_s, ...(this.#record.held ? { private: true } : {}), ...work });
		if (work.issue?.repo !== this.#issue?.repo || work.issue?.number !== this.#issue?.number) this.#sameIssue.clear();
		this.#issue = work.issue;
		this.#compareIssues();
	}

	/**
	 * Tells the person and the agent of a conversation on the same issue, once until either works on something else. It
	 * starts no run. One that is gone may come back to the issue, which is no news; one on this machine is in plain sight.
	 */
	#compareIssues(): void {
		const own = this.#issue;
		const { member, deviceName } = this.#store?.settings ?? {};
		if (!own || member === undefined) return;
		const there = [...this.#peers.values()].flatMap(peers => peers.flatMap(peer => peer.conversations));
		// A project that does not have the repository shows the conversation without its issue, and so does the relay for a
		// moment after a resume. Only one that shows something else has left the issue.
		const same = new Set(there.filter(({ issue }) => issue?.repo === own.repo && issue.number === own.number).map(({ address }) => address));
		for (const { address, branch, issue } of there) if ((branch || issue) && !same.has(address)) this.#sameIssue.delete(address);
		for (const address of same) {
			const parsed = parseAddress(address);
			if (parsed?.kind !== "conversation" || (parsed.member === member && parsed.device === deviceName) || this.#sameIssue.has(address)) continue;
			this.#sameIssue.add(address);
			const text = sameIssueText(address, member, own);
			this.#tell(text);
			this.notice(`omp-mesh: ${text}`);
		}
	}

	roster(): Roster | undefined {
		if (!this.#store || !this.#address) return undefined;
		const { member } = this.#store.settings;
		const joined = this.#joined.map(project => ({
			project,
			peers: (this.#peers.get(project) ?? [])
				.map(peer => ({ ...peer, conversations: peer.conversations.filter(one => one.address !== this.#address) }))
				.filter(peer => peer.member !== member || peer.conversations.length > 0),
		}));
		return { self: this.#address, member, joined };
	}

	#syncPeers(): void {
		const { member } = this.#store?.settings ?? { member: "" };
		const addresses = new Set<string>([...this.#asked.values(), ...this.#owed.keys(), ...this.#followUps]);
		// Only what can be written to is an agent here: an address that always fails is not offered.
		for (const project of this.#joined) {
			addresses.add(`${member}@${project}`);
			for (const peer of this.#peers.get(project) ?? []) {
				if (peer.member === member) for (const { address } of peer.conversations) addresses.add(address);
			}
		}
		if (this.#address) addresses.delete(this.#address);
		for (const written of this.#aliases) if (addresses.has(this.#real(written))) addresses.add(written);
		this.#standIns.keep(addresses);
		for (const to of this.#followUps) this.#standIns.expect(to, this.#online(this.#real(to)) ? "soon" : "later");
		for (const [id, to] of this.#asked) {
			if (this.#sending.has(id)) continue;
			const online = this.#online(this.#real(to));
			if (online) this.#there.add(id);
			// Told before the wait ends, so that it is read with what omp says.
			else if (this.#there.delete(id) && !this.#held.has(id)) this.#tell(goneText(to));
			this.#standIns.expect(to, online && !this.#held.has(id) ? "soon" : "later");
		}
		this.#showStatus();
	}

	/** Whether someone is connected at this address now; a lost connection is not. */
	#online(address: string): boolean {
		const parsed = parseAddress(address);
		if (!parsed || parsed.kind === "anyone") return false;
		return [...this.#peers].some(([project, peers]) =>
			peers.some(
				peer =>
					peer.member === parsed.member &&
					peer.conversations.some(one => one.state !== "away" && one.address !== this.#address && (parsed.kind === "conversation" ? one.address === address : parsed.project === project)),
			),
		);
	}

	/** Messages to this person in the last day, the conversation that took each and what became of it, newest first. */
	landed(): { from: string; by: string; minutesAgo: number; outcome: RelayFrameOf<"landed">["items"][number]["outcome"] }[] {
		const since = (Date.now() - this.#landed.at) / 1000;
		return this.#landed.items.map(({ from, by, sent_ago_s, outcome }) => ({ from, by, outcome, minutesAgo: Math.floor((sent_ago_s + since) / 60) }));
	}

	/** What the agent should know before it goes on, once. */
	news(): string | undefined {
		const roster = this.roster();
		const line = (roster && rosterLine(roster)) ?? "";
		const parts = [...(line !== this.#told ? [line] : []), ...this.#facts].filter(Boolean);
		this.#told = line;
		this.#facts = [];
		return parts.length ? parts.join("\n") : undefined;
	}

	/** What became of the agent's messages, for a run that is going on. Only the plugin's own sentences. */
	takeFacts(): string | undefined {
		if (this.#facts.length === 0) return undefined;
		const facts = this.#facts.join("\n");
		this.#facts = [];
		return facts;
	}

	#tell(fact: string): void {
		if (!this.#facts.includes(fact)) this.#facts.push(fact);
	}

	/**
	 * Gives omp an agent for each `me@…` address a tool call is about to write to or read, so that every way of writing to
	 * an address reaches it.
	 */
	alias(input: Record<string, unknown>): void {
		const member = this.#store?.settings.member;
		if (!member) return;
		for (const text of [input.path, input.command, input.code]) {
			if (typeof text !== "string") continue;
			for (const [, written] of text.matchAll(OWN_IN_CALL)) {
				if (!this.#standIns.has(this.#real(written))) continue;
				this.#aliases.add(written);
				this.#standIns.add(written);
			}
		}
	}

	/**
	 * Why a write to a teammate's address must fail at once, in words that say it: of an address it has no agent for, omp
	 * would only say that none runs.
	 */
	writeRefusal(written: string): string | undefined {
		const member = this.#store?.settings.member;
		if (!member) return written.startsWith(OWN) || parseAddress(written) ? `omp-mesh: not sent: ${NOT_CONNECTED}.` : undefined;
		const real = this.#real(written);
		if (!parseAddress(real) || reachable(real, member)) return undefined;
		return `omp-mesh: not sent: ${SWITCHED_OFF}. Read agent://peers for the addresses you can write to.`;
	}

	/** What to answer in place of a `read` of a teammate's conversation. */
	remoteRead(path: string, main: boolean): string | undefined {
		const address = REMOTE_READ.exec(path)?.[1];
		return address !== undefined && isTeammate(address) ? remoteReadText(address, main) : undefined;
	}

	toolStarted(callId: string, tool: string): void {
		this.#inbound?.toolStarted(callId, tool);
	}
	toolEnded(callId: string): void {
		this.#inbound?.toolEnded(callId);
	}
	stepStarted(): void {
		this.#inbound?.stepStarted();
	}
	runStarted(): void {
		this.#runOver = false;
		this.meter.runStarted();
		this.#publishLocal();
	}
	/** `willContinue`: omp goes on by itself. */
	runEnded(willContinue: boolean): void {
		this.#runOver = true;
		this.meter.runEnded(willContinue);
		if (!willContinue) {
			this.meter.tally.freeze();
			this.#sendNumbers();
		}
		this.#publishLocal();
		for (const to of this.#followUps) if (!this.#open(to)) this.#standIns.expect(to, "none");
		this.#followUps.clear();
		this.#unasked.runEnded(() => this.#recorded());
		this.#inbound?.runEnded();
	}

	/** Whether this model call is of a run that a late message started by itself, which must be stopped. */
	startedByStranded(messages: Parameters<Unasked["startedRun"]>[0]): boolean {
		if (!this.#unasked.startedRun(messages)) return false;
		this.notice("omp-mesh: a message arrived as a run ended and was not allowed to start a new one. It is in the conversation and is read with your next prompt.");
		return true;
	}

	/** The status line is gone on a narrow screen and while the agent works; what waits is also drawn above the composer. */
	#showWaiting(): void {
		const waiting = this.waiting;
		const answered = this.answered.length;
		// The relay counts for all of the person's conversations; the text is known only of what this one fetched.
		const shows = this.pending().length >= waiting ? ". /mesh shows them" : "";
		const text = waiting > 0 ? `mesh: ${waiting} message(s) wait for your next prompt${answered ? `, ${answered} answered in your name` : ""}${shows}` : undefined;
		if (text === this.#widget || !this.#ctx?.hasUI) return;
		this.#widget = text;
		this.#ctx.ui.setWidget(ENTRY, text === undefined ? undefined : [text]);
	}

	#showStatus(): void {
		this.#showWaiting();
		if (!this.#ctx?.hasUI) return;
		if (!this.#store) return this.#ctx.ui.setStatus(ENTRY, undefined);
		const conversations = this.roster()?.joined.flatMap(({ peers }) => peers.flatMap(peer => peer.conversations.filter(one => one.state !== "away").map(one => one.address))) ?? [];
		const there = new Set(conversations).size;
		const up = `${there} agent${there === 1 ? "" : "s"} here`;
		const state = this.linkState === "up" ? (this.#vouched ? up : "not vouched for, see /mesh") : this.linkState === "replaced" ? "open elsewhere" : this.linkState === "revoked" ? "removed" : "reconnecting";
		const project = this.#joined[0] ?? this.#projects[0] ?? "";
		const extra = [...(this.#record.held ? ["asks before sending"] : []), ...(this.waiting ? [`${this.waiting} waiting`] : [])];
		this.#ctx.ui.setStatus(ENTRY, `mesh ${project} · ${[state, ...extra].join(" · ")}`);
	}

	/** The way out for everything an agent writes to a teammate. Throws the words the agent reads. */
	async #send(to: string, message: IrcMessage): Promise<void> {
		if (message.broadcast) throw new Error("teammates do not get messages to all; write to one of them");
		if (message.from !== "Main" || message.wakeRelay) throw new Error("only the main agent writes to teammates. Tell it what you need to know");
		const real = this.#real(to);
		if (!reachable(real, this.#store?.settings.member ?? "")) throw new Error(`not sent: ${SWITCHED_OFF}`);
		const question = this.#owed.get(real);
		const parsed = parseAddress(real);
		// A conversation takes only what is written for a project it serves: one it is listed on, or the one its question
		// was signed for. The relay's own word of where the asker works is not used.
		const project =
			parsed && parsed.kind !== "conversation"
				? parsed.project
				: (question?.project ?? this.#joined.find(one => this.#peers.get(one)?.some(peer => peer.conversations.some(there => there.address === real))) ?? this.#joined[0] ?? this.#projects[0]);
		if (!project) throw new Error("not sent: this conversation is on no project of the relay");
		const state = await this.#deliver(
			{
				id: isUuid(message.id) ? message.id : crypto.randomUUID(),
				kind: message.progress ? "progress" : "message",
				to: real,
				project,
				body: message.body,
				reply_to: question?.id,
				hops: this.#cause === undefined ? 0 : this.#cause + 1,
			},
			to,
		);
		const online = this.#online(real);
		const coming = state.state !== "held" && online ? "soon" : "later";
		if (message.progress) {
			// Followed so that its sender hears when it waits.
			this.#replies.set(state.id, to);
		} else if (question) {
			this.#owed.delete(real);
			this.#replies.set(state.id, to);
			this.#followUps.add(to);
			if (!this.#open(to)) this.#standIns.expect(to, coming);
		} else {
			this.#asked.set(state.id, to);
			this.#note({ asked: state.id, to, by: this.#sessionId });
			if (state.state === "held") this.#held.add(state.id);
			if (online) this.#there.add(state.id);
			this.#standIns.expect(to, coming);
		}
		this.#sent.set(to, { to, text: sentText(to, state.state, online, message.progress === true) });
	}

	/** Whether a question to this address is still open. */
	#open(to: string): boolean {
		return [...this.#asked.values()].includes(to);
	}

	/** The address as the relay knows it: `me@…` is the person's own name. */
	#real(written: string): string {
		return written.startsWith(OWN) ? `${this.#store?.settings.member}@${written.slice(OWN.length)}` : written;
	}

	/** The words for a `write` that omp reports as delivered. */
	takeSentText(address: string): string | undefined {
		const sent = this.#sent.get(address);
		this.#sent.delete(address);
		return sent?.text;
	}

	/**
	 * Checks, signs and stores one message at the relay. `written`: the address as the agent wrote it. `unanswered`: the
	 * relay has not said that it stored it.
	 */
	async #deliver(draft: Omit<SendEnvelope, "from" | "sent_at" | "sig">, written: string, automatic = false): Promise<{ id: string; state: DeliveryState | "unanswered" }> {
		const store = this.#store;
		const turn = this.#turn;
		if (!store) throw new Error("not sent: this conversation has no relay");
		if (Buffer.byteLength(draft.body) > MAX_BODY_BYTES) throw new Error(`not sent: ${refusedText(draft.to, "too_large")}`);
		const secrets = secretsIn(draft.body);
		if (secrets.length) {
			this.meter.secret();
			throw new Error(`not sent: it contains what looks like a secret (${secrets.join(", ")}). Leave it out`);
		}
		const down = () => new Error(`not sent: ${this.#link?.problem ?? "the relay is not reachable right now. Nothing was stored; try again later or go on without it"}`);
		if (this.#link?.state !== "up" || !this.#address) throw down();
		if (!fitsFrame({ ...draft, from: this.#address, sent_at: Date.now() })) throw new Error(`not sent: ${refusedText(draft.to, "frame_too_large")}`);
		this.#heed();
		if (this.#record.held) {
			if (automatic) throw new Error("not sent: this conversation asks its person first");
			if (!(await this.release(draft.to, draft.body))) throw new Error("not sent: this conversation has read something from outside this relay, and its person did not approve the message");
			if (turn !== this.#turn || this.#link?.state !== "up") throw new Error("not sent: the connection changed meanwhile");
		}
		const from = this.#address;
		const sent_at = Date.now();
		const { id, kind, to, project, body, reply_to, hops } = draft;
		const sig = signStatement(store.deviceKey, ["message", store.settings.key, id, kind, from, to, project, body, reply_to ?? "", hops, sent_at]);
		const { promise, resolve } = Promise.withResolvers<Parameters<Sending["settle"]>[0]>();
		const envelope: SendEnvelope = { ...draft, from, sent_at, sig };
		const auto = automatic || this.#cause !== undefined;
		const sending: Sending = {
			envelope,
			auto,
			written,
			firstAt: sent_at,
			settle: result => {
				this.#sending.delete(id);
				if (sending.late && result !== "silent") this.#answeredLate(id, written, result);
				resolve(result);
			},
		};
		this.#sending.set(id, sending);
		this.#link.send({ t: "send", envelope, ...(auto ? { auto } : {}) });
		// No answer in time is not a failure: the message may be stored. It is sent again under the same id when the relay is back.
		const result = await Promise.race([promise, Bun.sleep(ACCEPT_MS).then(() => "slow" as const)]);
		if (result === "slow") {
			sending.late = true;
			this.notice(`omp-mesh: the relay has not answered about the message to ${written}; it may not have been sent.`, "warning");
			return { id, state: "unanswered" };
		}
		if (result === "silent") throw new Error("not sent: the conversation changed meanwhile");
		if (typeof result === "object") throw new Error(`not sent: ${refusedText(to, result.code, result.retry_after_ms)}`);
		return { id, state: result };
	}

	/** The relay answered a send that was reported as unanswered. */
	#answeredLate(id: string, written: string, result: DeliveryState | { code: ErrorCode; retry_after_ms?: number }): void {
		if (typeof result !== "object") return this.#tell(storedText(written));
		this.#tell(notSentText(written, refusedText(written, result.code, result.retry_after_ms)));
		this.#close(id, false);
	}

	/** After a reconnect: repeats what had no answer while that is still recent, and asks about everything else. */
	#resend(): void {
		this.#giveUp();
		for (const { envelope, auto } of this.#sending.values()) this.#link?.send({ t: "send", envelope, ...(auto ? { auto } : {}) });
		const ids = [...this.#asked.keys()].filter(id => !this.#sending.has(id)).slice(-100);
		if (ids.length) this.#link?.send({ t: "query", ids });
	}

	/** Ends the repeating of sends the relay never answered. What it did store, `query` and the answer still tell. */
	#giveUp(): void {
		for (const [id, { written, firstAt }] of this.#sending) {
			if (Date.now() - firstAt < RETRY_MS) continue;
			this.#sending.delete(id);
			this.#replies.delete(id);
			this.#tell(neverAnsweredText(written));
			this.notice(`omp-mesh: the relay never answered about the message to ${written}; it may not have been sent.`, "warning");
			if (this.#asked.has(id)) this.#standIns.expect(written, "none");
		}
	}

	#receipt(id: string, state: DeliveryState, reason?: Reason): void {
		const to = this.#asked.get(id) ?? this.#replies.get(id);
		if (!to) return;
		const text = receiptText(to, state, reason);
		// Before the wait ends, so that the run reads why together with it.
		if (text) this.#tell(text);
		if (state === "held") {
			this.notice(`omp-mesh: ${text}`);
			if (this.#followUps.has(to) && !this.#open(to)) this.#standIns.expect(to, "later");
			if (!this.#asked.has(id)) return;
			this.#held.add(id);
			this.#standIns.expect(to, "later");
		} else if (text) {
			this.#replies.delete(id);
			this.#close(id, false);
		}
	}

	/** The answer to an own question is here and waits for the person: whoever waits for it must hear of that. */
	#heldHere(id: string, from: string, reason: Reason): void {
		const to = this.#asked.get(id);
		if (!to) return;
		this.#held.add(id);
		this.#tell(waitsHereText(from, to, reason));
		this.#standIns.expect(to, "later");
	}

	/** `entered`: the answer is in the conversation; otherwise none is coming. */
	#close(id: string, entered: boolean): void {
		const to = this.#asked.get(id);
		if (!to) return;
		this.#asked.delete(id);
		this.#held.delete(id);
		this.#there.delete(id);
		this.#note({ answered: id });
		if (this.#open(to)) return;
		if (entered) this.#standIns.answered(to);
		else this.#standIns.expect(to, "none");
	}

	/** The ids of the teammates' messages that are in the conversation's session. */
	#recorded(): Set<string> {
		const ids = new Set<string>();
		for (const entry of this.#ctx?.sessionManager.getEntries() ?? []) {
			if (entry.type !== "custom_message" || entry.customType !== "irc:incoming") continue;
			const details: unknown = entry.details;
			if (typeof details === "object" && details !== null && "id" in details && typeof details.id === "string") ids.add(details.id);
		}
		return ids;
	}

	#inboundHost(store: RelayStore, link: Link, turn: number): InboundHost {
		const mesh = this;
		const sessionManager = this.#ctx?.sessionManager;
		const { key, member } = store.settings;
		return {
			relayKey: key,
			member,
			sessionId: this.#sessionId,
			get sessionFile() {
				return sessionManager?.getSessionFile();
			},
			get address() {
				return mesh.#address;
			},
			trusts: publicKey => store.settings.trusted.includes(publicKey),
			deviceKey: device => this.#devices.find(one => one.id === device)?.key,
			send: frame => link.send(frame),
			asked: id => this.#asked.get(id),
			projects: () => this.#projects,
			silent: () => {
				if (turn !== this.#turn) return "waiting";
				this.#heed();
				if (this.#record.held) return "held_conversation";
				return this.#ctx?.runEphemeralTurn && this.#ctx.model ? undefined : "waiting";
			},
			idle: () => this.#runOver || !mainSession()?.isStreaming,
			entering: (envelope, how, answered) => {
				if (how !== "prompt" && turn === this.#turn) {
					this.meter.message();
					this.#publishLocal();
				}
				// What came along with a prompt did not cause what follows; the person did.
				if (how !== "prompt") this.#cause = Math.max(this.#cause ?? 0, envelope.hops);
				if (envelope.kind === "message" && !answered && !(envelope.reply_to && this.#asked.has(envelope.reply_to))) {
					this.#owed.set(envelope.sender.address, envelope);
				}
				// The guard on pushes and the like is up before the model can read a word of it.
				if (this.#record.mesh || turn !== this.#turn) return;
				this.#record = { ...this.#record, mesh: true };
				this.#save();
			},
			hand: async (envelope, body) => {
				const { address } = envelope.sender;
				this.#standIns.add(address);
				await mainSession()?.deliverIrcMessage({
					id: envelope.id,
					from: address,
					to: "Main",
					body,
					ts: envelope.sent_at,
					...(envelope.reply_to ? { replyTo: envelope.reply_to } : {}),
					...(envelope.kind === "progress" ? { progress: true } : {}),
				});
			},
			entered: envelope => {
				// After the hand-over: a `wait` ends on the message, not on an agent that seems to have finished.
				if (envelope.kind !== "message") return;
				if (envelope.reply_to) this.#close(envelope.reply_to, true);
				for (const to of this.#followUps) {
					if (this.#real(to) !== envelope.sender.address) continue;
					this.#followUps.delete(to);
					if (!this.#open(to)) this.#standIns.answered(to);
				}
			},
			queued: from => mainSession()?.hasQueuedIrcFrom(from) ?? false,
			unasked: this.#unasked,
			recorded: () => this.#recorded(),
			persist: async () => sessionManager?.ensureOnDisk(),
			sideTurn: async (promptText, signal) => {
				const ctx = this.#ctx;
				if (turn !== this.#turn || !ctx?.runEphemeralTurn) throw new Error("no side turns here");
				try {
					// omp would cut a reply at 4 KiB without a word; what does not fit a message is cut below, and says so.
					const { replyText, assistantMessage } = await ctx.runEphemeralTurn({ promptText, tools: false, signal, dedupeReply: false, purpose: SIDE_PURPOSE });
					return assistantMessage.stopReason === "length" ? `${replyText.trim()}\n${CUT}` : replyText;
				} finally {
					if (turn === this.#turn) this.meter.scan(ctx);
				}
			},
			reply: async (question, text) => {
				if (turn !== this.#turn) throw new Error("another conversation is open");
				const { address } = question.sender;
				const draft = { id: crypto.randomUUID(), kind: "message" as const, to: address, project: question.project, reply_to: question.id, hops: question.hops + 1 };
				const room = { ...draft, from: this.#address ?? "", sent_at: Date.now() };
				const body = automaticBody(text, body => Buffer.byteLength(body) <= MAX_BODY_BYTES && fitsFrame({ ...room, body }));
				const state = await this.#deliver({ ...draft, body }, address, true);
				this.#replies.set(state.id, address);
			},
			heldHere: (id, from, reason) => this.#heldHere(id, from, reason),
			notice: text => this.notice(text),
			waits: () => this.#showStatus(),
		};
	}

	/** Someone is at this omp, so this is where to ask about owners the relay named since the machine joined. */
	async #askOwners(): Promise<void> {
		const store = this.#store;
		if (!store || !this.#ctx?.hasUI || this.#asking) return;
		this.#asking = true;
		try {
			await askOwners(store, store.newOwners(), (title, message) => this.#confirm(title, message));
		} finally {
			this.#asking = false;
		}
	}

	/** A person typed a prompt. */
	async typed(): Promise<void> {
		this.#cause = undefined;
		this.#typedAt = Date.now();
		this.meter.prompt();
		this.#unasked.prompted();
		this.#link?.reclaim();
		// `take_held` is followed by a heartbeat, whose answer says that all of it has come.
		const taken = this.#inbound?.prompted();
		this.#publishStatus();
		await taken;
		this.#showStatus();
		void this.#askOwners().catch(() => {});
	}

	/** Something happened that may have shown, or dropped, a message omp had accepted. */
	async changed(): Promise<void> {
		this.#publishStatus();
		await this.#inbound?.settle();
		// What a prompt asked for and came too late for it still joins the run it started.
		if (mainSession()?.isStreaming) await this.#inbound?.handWaiting();
		this.#showWaiting();
	}

	/** A code for another machine of the same person, with a secret the relay never sees. */
	async makeCode(): Promise<string> {
		const store = this.#store;
		if (!store || this.#link?.state !== "up") throw new Error("not connected right now");
		this.#code = Promise.withResolvers();
		this.#link.send({ t: "invite" });
		const timer = setTimeout(() => this.#code?.reject(new Error("the relay did not answer")), ACCEPT_MS);
		try {
			const { id, secret } = await this.#code.promise;
			const vouch = newSecret();
			store.update(now => ({ minted: { ...now.minted, [id]: vouch } }));
			const { key, url } = store.settings;
			return formatCode({ id, secret, relayKey: key, url, vouch: { by: store.deviceKey.publicKey, secret: vouch } });
		} finally {
			clearTimeout(timer);
			this.#code = undefined;
		}
	}
}

/**
 * When a person last wrote in this conversation, by its session. What omp or an agent wrote in their place says so, and a
 * teammate's message is no user message; an extension's prompt counts as theirs unless the extension says otherwise.
 */
export function lastTyped(entries: readonly SessionEntry[]): number | undefined {
	for (let at = entries.length - 1; at >= 0; at--) {
		const entry = entries[at];
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && !message.synthetic && message.attribution !== "agent") return message.timestamp;
	}
	return undefined;
}

/** The kinds of secret in a text. Commit ids and message ids look random but are what teammates talk about. */
export function secretsIn(text: string): string[] {
	const found = detectPastedSecrets(text).filter(({ kind, value }) => kind !== "high-entropy" || !/^(?:[0-9a-f]{7,64}|[0-9a-f-]{36})$/i.test(value));
	return [...new Set(found.map(({ label }) => label))];
}
