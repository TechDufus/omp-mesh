/** The mesh side of the conversation omp shows right now: which relay it has, who it can reach, and what it sends. */
import { join } from "node:path";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { detectPastedSecrets } from "@oh-my-pi/pi-coding-agent/secrets/detect";
import { getActiveProfile } from "@oh-my-pi/pi-utils";
import {
	agentKey,
	ANYONE,
	type DeliveryState,
	type Envelope,
	type ErrorCode,
	isBranch,
	isUuid,
	MAX_BODY_BYTES,
	type MeshDevice,
	newSecret,
	formatCode,
	ownerOf,
	parseAddress,
	type Peer,
	type Reason,
	type RelayFrame,
	type RelayFrameOf,
	RETRY_MS,
	type SendEnvelope,
	signStatement,
} from "@omp-mesh/protocol";
import { decide, inheritedRecord } from "./binding";
import { RelayStore } from "./config";
import type { HoldScope } from "./hold";
import { Inbound, type InboundHost } from "./inbound";
import { Journal } from "./journal";
import { Link, type LinkState, refreshCatalog } from "./link";
import { LocalSessions } from "./local";
import { mainSession, StandIns } from "./peers";
import { PublicRepos } from "./public";
import { type Checkout, checkoutOf } from "./repos";
import { type HoldReason, type SessionRecord, Sessions } from "./sessions";
import { issueOf, receiptText, refusedText, type Roster, rosterLine, sentText } from "./wording";

/** How long a send waits for the relay to say that it stored the message. */
const ACCEPT_MS = 5_000;
/** How long a new conversation waits to hear of projects added since; every tool call and prompt waits with it. */
const REFRESH_MS = 2_000;
const ENTRY = "omp-mesh";

/** What the plugin writes into the conversation itself, so that a resumed or copied one still knows it. */
type Note = { record: SessionRecord } | { asked: string; to: string; by: string } | { answered: string };

interface Sending {
	envelope: SendEnvelope;
	firstAt: number;
	settle(result: DeliveryState | ErrorCode | "silent"): void;
}

const HOLD_WORDS: Record<HoldReason["kind"], string> = {
	repository: "read a repository that is not part of this relay",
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

	/** Changes with every conversation; work started for an earlier one stops when it notices. */
	#turn = 0;
	#ready: Promise<void> = Promise.resolve();
	#ctx: ExtensionContext | undefined;
	#sessionId = "";
	#record: SessionRecord = { relay: null };
	#checkout: Checkout | undefined;
	#store: RelayStore | undefined;
	#link: Link | undefined;
	#inbound: Inbound | undefined;
	#opened = false;
	#address: string | undefined;
	#joined: string[] = [];
	#projects: string[] = [];
	#peers = new Map<string, Peer[]>();
	#devices: MeshDevice[] = [];
	#landed: { items: RelayFrameOf<"landed">["items"]; at: number } = { items: [], at: 0 };

	/** Open questions of this conversation: message id to the address it went to. */
	readonly #asked = new Map<string, string>();
	/** Those of them that wait for the other person. */
	readonly #held = new Set<string>();
	/** Messages in this conversation that expect an answer: sender to message id. */
	readonly #owed = new Map<string, Envelope>();
	readonly #sending = new Map<string, Sending>();
	readonly #sent = new Map<string, { to: string; text: string }>();
	#asking = false;
	/** Said once that something failed; saying it every time would bury the session. */
	#troubled = false;
	#facts: string[] = [];
	#told = "";
	#typedAt: number | undefined;
	/** Hops of the message that caused what the agent does now; undefined after a person typed. */
	#cause: number | undefined;
	#code: PromiseWithResolvers<{ id: string; secret: string }> | undefined;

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
	get waiting(): number {
		return this.#inbound?.waiting ?? 0;
	}
	get address(): string | undefined {
		return this.#address;
	}

	/**
	 * Starts over for the conversation omp shows now. `left`: how the one before it ends. `unused`: nothing was said in this
	 * one yet, so what was decided about it before does not count.
	 */
	bind(pi: ExtensionAPI, ctx: ExtensionContext, { left = "bye", unused = false }: { left?: "bye" | "retire"; unused?: boolean } = {}): void {
		this.#leave(left);
		this.#pi = pi;
		const turn = ++this.#turn;
		this.#ctx = ctx;
		this.#opened = true;
		this.#sessionId = ctx.sessionManager.getSessionId();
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
	follow(): void {
		const own = this.locals.get(process.pid);
		this.#sessionId = own?.sessionId ?? "";
		this.#record = own ? (this.sessions.get(own.sessionId) ?? { relay: own.relay }) : { relay: null };
		if (this.#store?.settings.key === this.#record.relay) return;
		this.#store = RelayStore.all(this.#root, () => {}).find(store => store.settings.key === this.#record.relay);
	}

	/** Takes over a hold that a subagent on another thread found. */
	#heed(): void {
		const found = this.sessions.get(this.#sessionId)?.held;
		if (found && !this.#record.held) this.hold(found);
	}

	/** Closes everything of the conversation, before anything of the next one exists. */
	#leave(farewell: "bye" | "retire"): void {
		this.#inbound?.close();
		this.#link?.stop(farewell);
		this.#standIns.clear();
		for (const sending of this.#sending.values()) sending.settle("silent");
		this.#sending.clear();
		this.#sent.clear();
		this.#asked.clear();
		this.#held.clear();
		this.#owed.clear();
		this.#peers.clear();
		this.#devices = [];
		this.#landed = { items: [], at: 0 };
		this.#facts = [];
		this.#told = "";
		this.#cause = undefined;
		this.#typedAt = undefined;
		this.#joined = [];
		this.#projects = [];
		this.#address = undefined;
		this.#checkout = undefined;
		this.#link = undefined;
		this.#inbound = undefined;
		this.#store = undefined;
		this.#record = { relay: null };
	}

	close(farewell: "bye" | "retire"): void {
		this.#turn++;
		this.#leave(farewell);
		this.locals.withdraw();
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
		// A project added since this machine last looked: ask the relay again, but only one this repository's owner belongs to.
		for (const store of stores) {
			const { owners } = store.settings;
			const repos = store.scope().repos;
			if (!checkout?.repos.some(repo => owners.includes(ownerOf(repo)) && !Object.hasOwn(repos, repo))) continue;
			await Promise.race([refreshCatalog(store).catch(() => {}), Bun.sleep(REFRESH_MS)]);
		}
		const relays = stores.map(store => store.scope());
		const env = this.#env();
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

	#env(): { profile?: string; daemonDir?: string } {
		const profile = getActiveProfile();
		const daemonDir = process.env.OMP_DAEMON_DIR;
		return { ...(profile ? { profile } : {}), ...(daemonDir ? { daemonDir } : {}) };
	}

	/** A pinned relay exists only in its own profile and daemon directory. */
	#here({ settings }: RelayStore): boolean {
		const env = this.#env();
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
		this.locals.publish({ sessionId: this.#sessionId, relay: this.#record.relay, held: this.#record.held !== undefined });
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
		if (held.kind !== "repository" || !store || !ctx?.hasUI) return (await this.#confirm(`Send this to ${to}?`, `${why}\n\n${text}`, ctx)) === true;
		const [once, always, no] = ["Send it", `Send it, and stop asking about ${held.what} on this relay`, "Do not send it"];
		const answer = await ctx.ui.select(`Send this to ${to}? ${why}\n\n${text}`, [once, always, no]);
		if (answer === always) {
			store.update(now => ({ allowed: [...new Set([...(now.allowed ?? []), held.what])] }));
			// Something else may have been read, or another conversation opened, while the question was on screen.
			const same = turn === this.#turn && this.#record.held === held && this.sessions.get(this.#sessionId)?.held?.what === held.what;
			if (same) {
				this.#record = { ...this.#record, held: undefined };
				this.#save(true);
				this.#publishLocal();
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
		this.#inbound = new Inbound(this.#inboundHost(store, link, turn), journal);
		link.start();
	}

	/** The relay's projects that the current folder is a repository of. */
	#listed(store: RelayStore): string[] {
		const repos = store.scope().repos;
		return [...new Set((this.#checkout?.repos ?? []).flatMap(repo => (Object.hasOwn(repos, repo) ? repos[repo] : [])))];
	}

	#linkChanged(state: LinkState): void {
		if (state === "revoked") this.notice("omp-mesh: this machine was removed from the relay. Join again with /mesh connect.", "warning");
		if (state === "version") this.notice("omp-mesh: the relay needs another version of this plugin.", "warning");
		if (state === "replaced") this.notice("omp-mesh: this conversation is open in another omp, which has the connection now. Type here to take it back.");
		if (state !== "up") for (const to of this.#asked.values()) this.#standIns.expect(to, "later");
		this.#showStatus();
	}

	#frame(frame: RelayFrame): void {
		switch (frame.t) {
			case "welcome":
				this.#address = frame.address;
				this.#joined = frame.joined;
				// Only the first connection counts as the person opening the conversation.
				this.#opened = false;
				this.#inbound?.reconcile(frame.open);
				this.#resend();
				this.#publishStatus();
				this.#syncPeers();
				break;
			case "devices":
				this.#devices = frame.devices;
				this.#learnDevices(frame.devices);
				break;
			case "catalog":
				this.#store?.setCatalog(frame.payload, frame.sig);
				this.#syncProjects();
				this.#syncPeers();
				break;
			case "presence":
				this.#peers.set(frame.project, frame.peers);
				this.#syncPeers();
				break;
			case "accepted":
				this.#sending.get(frame.id)?.settle(frame.state);
				break;
			case "error":
				if (frame.id) this.#sending.get(frame.id)?.settle(frame.code);
				else this.#code?.reject(new Error("the relay refused it"));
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
		this.#later(this.#inbound?.settle());
		this.#later(this.#look());
	}

	/** The folder can change without an event, and the branch always does. */
	async #look(): Promise<void> {
		const turn = this.#turn;
		const cwd = this.#ctx?.sessionManager.getCwd();
		if (!cwd || !this.#store) return;
		const checkout = await checkoutOf(cwd);
		if (turn !== this.#turn) return;
		this.#checkout = checkout;
		this.#syncProjects();
		this.#publishStatus();
	}

	#syncProjects(): void {
		if (!this.#store) return;
		const names = this.#listed(this.#store);
		// Outside every project the conversation keeps the ones it had: it still knows what it knew.
		if (names.length === 0 || names.join() === this.#projects.join()) return;
		this.#projects = names;
		this.#link?.send({ t: "projects", names });
	}

	#publishStatus(): void {
		this.#heed();
		const state = mainSession()?.isStreaming ? "busy" : "idle";
		const typed_ago_s = this.#typedAt === undefined ? undefined : Math.floor((Date.now() - this.#typedAt) / 1000);
		const branch = this.#checkout?.branch;
		const repo = this.#checkout?.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		// A branch is free text an agent can choose, so a held conversation publishes none.
		const shown = branch && repo && !this.#record.held && isBranch(branch);
		this.#link?.send({ t: "status", state, typed_ago_s, ...(shown ? { branch, issue: issueOf(branch, repo) } : {}) });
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
		return { self: this.#address, member, joined, others: this.#store.catalog.projects.map(project => project.name).filter(name => !this.#joined.includes(name)) };
	}

	#syncPeers(): void {
		const { member } = this.#store?.settings ?? { member: "" };
		const addresses = new Set<string>([...this.#asked.values(), ...this.#owed.keys()]);
		for (const project of this.#joined) {
			addresses.add(`${member}@${project}`);
			for (const peer of this.#peers.get(project) ?? []) {
				addresses.add(`${peer.member}@${project}`);
				for (const { address } of peer.conversations) addresses.add(address);
			}
		}
		for (const { name } of this.#store?.catalog.projects ?? []) addresses.add(`${ANYONE}@${name}`);
		if (this.#address) addresses.delete(this.#address);
		this.#standIns.keep(addresses);
		for (const [id, to] of this.#asked) if (!this.#sending.has(id)) this.#standIns.expect(to, this.#online(to) && !this.#held.has(id) ? "soon" : "later");
		this.#showStatus();
	}

	#online(address: string): boolean {
		const parsed = parseAddress(address);
		if (parsed?.kind === "anyone") return !this.#joined.includes(parsed.project) || (this.#peers.get(parsed.project) ?? []).some(peer => peer.conversations.length > 0);
		return [...this.#peers].some(([project, peers]) =>
			peers.some(
				peer =>
					peer.member === parsed?.member &&
					peer.conversations.some(one => one.address !== this.#address && (parsed.kind === "conversation" ? one.address === address : parsed.project === project)),
			),
		);
	}

	/** Messages to this person in the last day and the conversation that took each, newest first. */
	landed(): { from: string; by: string; minutesAgo: number }[] {
		const since = (Date.now() - this.#landed.at) / 1000;
		return this.#landed.items.map(({ from, by, sent_ago_s }) => ({ from, by, minutesAgo: Math.floor((sent_ago_s + since) / 60) }));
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

	#showStatus(): void {
		if (!this.#ctx?.hasUI) return;
		if (!this.#store) return this.#ctx.ui.setStatus(ENTRY, undefined);
		const there = this.roster()?.joined.reduce((sum, { peers }) => sum + peers.filter(peer => peer.conversations.length > 0).length, 0) ?? 0;
		const state = this.linkState === "up" ? `${there} here` : this.linkState === "replaced" ? "open elsewhere" : this.linkState === "revoked" ? "removed" : "reconnecting";
		const project = this.#joined[0] ?? this.#projects[0] ?? "";
		const extra = [...(this.#record.held ? ["asks before sending"] : []), ...(this.waiting ? [`${this.waiting} waiting`] : [])];
		this.#ctx.ui.setStatus(ENTRY, `mesh ${project} · ${[state, ...extra].join(" · ")}`);
	}

	/** The way out for everything an agent writes to a teammate. Throws the words the agent reads. */
	async #send(to: string, message: IrcMessage): Promise<void> {
		if (message.broadcast) throw new Error("teammates do not get messages to all; write to one of them");
		if (message.from !== "Main" || message.wakeRelay) throw new Error("only the main agent writes to teammates. Tell it what you need to know");
		const question = this.#owed.get(to);
		const parsed = parseAddress(to);
		const project = parsed && parsed.kind !== "conversation" ? parsed.project : (question?.sender.project ?? this.#joined[0] ?? this.#projects[0]);
		if (!project) throw new Error("not sent: this conversation is on no project of the relay");
		const state = await this.#deliver({
			id: isUuid(message.id) ? message.id : crypto.randomUUID(),
			kind: message.progress ? "progress" : "message",
			to,
			project,
			body: message.body,
			reply_to: question?.id,
			hops: this.#cause === undefined ? 0 : this.#cause + 1,
		});
		if (message.progress) return;
		if (question) this.#owed.delete(to);
		else {
			this.#asked.set(state.id, to);
			this.#note({ asked: state.id, to, by: this.#sessionId });
			this.#standIns.expect(to, state.state !== "held" && this.#online(to) ? "soon" : "later");
		}
		this.#sent.set(to, { to, text: sentText(to, state.state, this.#online(to)) });
	}

	/** The words for a `write` that omp reports as delivered. */
	takeSentText(address: string): string | undefined {
		const sent = this.#sent.get(address);
		this.#sent.delete(address);
		return sent?.text;
	}

	/** Checks, signs and stores one message at the relay. */
	async #deliver(draft: Omit<SendEnvelope, "from" | "sent_at" | "sig">, automatic = false): Promise<{ id: string; state: DeliveryState }> {
		const store = this.#store;
		const turn = this.#turn;
		if (!store) throw new Error("not sent: this conversation has no relay");
		if (Buffer.byteLength(draft.body) > MAX_BODY_BYTES) throw new Error(`not sent: ${refusedText(draft.to, "too_large")}`);
		const secrets = secretsIn(draft.body);
		if (secrets.length) throw new Error(`not sent: it contains what looks like a secret (${secrets.join(", ")}). Leave it out`);
		if (this.#link?.state !== "up" || !this.#address) throw new Error("not sent: the relay is not reachable right now. Nothing was stored; try again later or go on without it");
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
		const { promise, resolve } = Promise.withResolvers<DeliveryState | ErrorCode | "silent">();
		const envelope: SendEnvelope = { ...draft, from, sent_at, sig };
		const sending: Sending = {
			envelope,
			firstAt: sent_at,
			settle: result => {
				this.#sending.delete(id);
				resolve(result);
			},
		};
		this.#sending.set(id, sending);
		this.#link.send({ t: "send", envelope });
		// No answer in time is not a failure: the message may be stored. It is sent again under the same id when the relay is back.
		const result = await Promise.race([promise, Bun.sleep(ACCEPT_MS).then(() => "slow" as const)]);
		if (result === "slow") return { id, state: "pending" };
		if (result === "silent") throw new Error("not sent: the conversation changed meanwhile");
		if (isError(result)) throw new Error(`not sent: ${refusedText(to, result)}`);
		return { id, state: result };
	}

	/** After a reconnect: repeats what had no answer while that is still recent, and asks about everything else. */
	#resend(): void {
		for (const [id, { envelope, firstAt }] of this.#sending) {
			if (Date.now() - firstAt < RETRY_MS) this.#link?.send({ t: "send", envelope });
			else this.#sending.delete(id);
		}
		const ids = [...this.#asked.keys()].filter(id => !this.#sending.has(id)).slice(-100);
		if (ids.length) this.#link?.send({ t: "query", ids });
	}

	#receipt(id: string, state: DeliveryState, reason?: Reason): void {
		const to = this.#asked.get(id);
		if (!to) return;
		const text = receiptText(to, state, reason);
		if (state === "held") {
			this.#held.add(id);
			this.#standIns.expect(to, "later");
		} else if (text) this.#close(id);
		if (text && !this.#facts.includes(text)) this.#facts.push(text);
	}

	#close(id: string): void {
		const to = this.#asked.get(id);
		if (!to) return;
		this.#asked.delete(id);
		this.#held.delete(id);
		this.#note({ answered: id });
		if (![...this.#asked.values()].includes(to)) this.#standIns.expect(to, "none");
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
			silent: () => {
				if (turn !== this.#turn) return "waiting";
				this.#heed();
				if (this.#record.held) return "held_conversation";
				return this.#ctx?.runEphemeralTurn && this.#ctx.model ? undefined : "waiting";
			},
			idle: () => !mainSession()?.isStreaming,
			hand: async (envelope, note) => {
				const { address } = envelope.sender;
				this.#standIns.add(address);
				await mainSession()?.deliverIrcMessage({
					id: envelope.id,
					from: address,
					to: "Main",
					body: note ? `${note}\n${envelope.body}` : envelope.body,
					ts: envelope.sent_at,
					...(envelope.reply_to ? { replyTo: envelope.reply_to } : {}),
					...(envelope.kind === "progress" ? { progress: true } : {}),
				});
			},
			queued: from => mainSession()?.hasQueuedIrcFrom(from) ?? false,
			recorded: () => {
				const ids = new Set<string>();
				for (const entry of sessionManager?.getEntries() ?? []) {
					if (entry.type !== "custom_message" || entry.customType !== "irc:incoming") continue;
					const details: unknown = entry.details;
					if (typeof details === "object" && details !== null && "id" in details && typeof details.id === "string") ids.add(details.id);
				}
				return ids;
			},
			persist: async () => sessionManager?.ensureOnDisk(),
			sideTurn: async (promptText, signal) => {
				if (turn !== this.#turn || !this.#ctx?.runEphemeralTurn) throw new Error("no side turns here");
				return (await this.#ctx.runEphemeralTurn({ promptText, tools: false, signal })).replyText;
			},
			reply: async (question, text) => {
				if (turn !== this.#turn) throw new Error("another conversation is open");
				await this.#deliver({ id: crypto.randomUUID(), kind: "message", to: question.sender.address, project: question.sender.project, body: text, reply_to: question.id, hops: question.hops + 1 }, true);
			},
			entered: (envelope, prompted) => {
				// What came along with a prompt did not cause what follows; the person did.
				if (!prompted) this.#cause = envelope.hops;
				if (envelope.kind === "message") {
					if (envelope.reply_to && this.#asked.has(envelope.reply_to)) this.#close(envelope.reply_to);
					else this.#owed.set(envelope.sender.address, envelope);
				}
				if (this.#record.mesh || turn !== this.#turn) return;
				this.#record = { ...this.#record, mesh: true };
				this.#save();
			},
			notice: text => this.notice(text),
		};
	}

	/** Someone is at this omp, so this is where to ask about owners the relay named since the machine joined. */
	async #askOwners(): Promise<void> {
		const store = this.#store;
		if (!store || !this.#ctx?.hasUI || this.#asking) return;
		const owners = store.newOwners();
		if (owners.length === 0) return;
		this.#asking = true;
		try {
			const yes = await this.#confirm(`${new URL(store.settings.url).hostname} now also covers ${owners.join(", ")}`, "Connect when you work in the repositories it lists there? If not, this machine stays silent in them.");
			if (yes === undefined) return;
			store.update(now => (yes ? { owners: [...now.owners, ...owners] } : { declined: [...(now.declined ?? []), ...owners] }));
		} finally {
			this.#asking = false;
		}
	}

	/** A person typed a prompt. */
	async typed(): Promise<void> {
		this.#cause = undefined;
		this.#typedAt = Date.now();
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
		// What came too late for the prompt itself still joins the run it started.
		if (this.#cause === undefined && mainSession()?.isStreaming) await this.#inbound?.handWaiting();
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

const ERRORS: Record<ErrorCode, true> = { bad_frame: true, unauthorized: true, forbidden: true, not_found: true, too_large: true, id_conflict: true, rate_limited: true, unavailable: true, unsupported: true };
const isError = (result: DeliveryState | ErrorCode): result is ErrorCode => Object.hasOwn(ERRORS, result);

/** The kinds of secret in a text. Commit ids and message ids look random but are what teammates talk about. */
export function secretsIn(text: string): string[] {
	const found = detectPastedSecrets(text).filter(({ kind, value }) => kind !== "high-entropy" || !/^(?:[0-9a-f]{7,64}|[0-9a-f-]{36})$/i.test(value));
	return [...new Set(found.map(({ label }) => label))];
}
