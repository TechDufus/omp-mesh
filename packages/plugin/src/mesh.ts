/** The mesh side of the conversation omp shows right now: which relay it has, who it can reach, and what it sends. */
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { detectPastedSecrets } from "@oh-my-pi/pi-coding-agent/secrets/detect";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	agentKey,
	type ClientFrameOf,
	type DeliveryState,
	type Envelope,
	type ErrorCode,
	fitsFrame,
	HEARTBEAT_MS,
	isBranch,
	isRepoPath,
	isUuid,
	type Issue,
	type MailDevice,
	MAX_BODY_BYTES,
	MOST_HOPS,
	type MeshDevice,
	newSecret,
	formatCode,
	parseAddress,
	type Peer,
	peerRecipients,
	type Reason,
	type RelayFrame,
	type RelayFrameOf,
	RETRY_MS,
	type SendEnvelope,
	signStatement,
	type UsageMode,
	type WaitingItem,
	type WaitWhy,
	type WorkItem,
} from "@omp-mesh/protocol";
import { askOwners, catchUp, currentEnv, decide, existsHere, inheritedRecord, type RelayScope } from "./binding";
import { RelayStore } from "./config";
import { type HoldScope, holdText, repoReason } from "./hold";
import { Inbound, type InboundHost, Owed, type Pending } from "./inbound";
import { Inbox } from "./inbox";
import { Journal } from "./journal";
import { LATE, within } from "./late";
import { Link, type LinkState } from "./link";
import { type LocalSession, LocalSessions } from "./local";
import { Meter, type Target } from "./meter";
import { BATCH_MS, Courier, numbersLine, numbersNotice, today } from "./numbers";
import { projectMailContext, standaloneWake } from "./peer-context";
import { PeerDirectory } from "./peer-directory";
import { PeerWakeBudget } from "./peer-mail";
import { type PeerPolicyBlock, peerPolicyBlock, watchPeerPolicy } from "./peer-policy";
import { isTeammate, mainSession, StandIns } from "./peers";
import { PublicRepos } from "./public";
import { type Checkout, checkoutOf, expandHome, realish } from "./repos";
import { SealedMail } from "./sealed-mail";
import { type HoldReason, type SessionRecord, Sessions } from "./sessions";
import { registerTool } from "./tool";
import { RUNNING, waitingVersion } from "./version";
import {
	changingText,
	CLAIM_WHAT,
	type Known,
	LEFT_MEANWHILE,
	claimAnsweredText,
	claimedText,
	claimFirstText,
	claimMetText,
	goneText,
	issueOf,
	NO_RELAY_HERE,
	noAddressText,
	notOursText,
	otherRelayText,
	somebodyElseText,
	ownAddressText,
	NOT_CONNECTED,
	neverAnsweredText,
	notSentText,
	neverSeenText,
	PROJECT_MAIL_ENCRYPTION_FAILED,
	PROJECT_MAIL_TEXT_ONLY,
	PROJECT_MAIL_UNAVAILABLE,
	reachable,
	receiptText,
	refusedText,
	remoteReadText,
	releasedText,
	type Roster,
	rosterLine,
	sameIssueText,
	sentText,
	storedText,
	theirsText,
	TOO_MANY_CLAIMS,
	untoldText,
	UNVOUCHED,
	WAKE_TIMEOUT,
	waitingText,
	waitsHereText,
} from "./wording";
import { type Change, type Claim, type Other, Work } from "./work";

/** How long a send waits for the relay to say that it stored the message, and `/mesh take` for what it fetches. */
const ACCEPT_MS = 5_000;
/** An agent does not wait longer than this for the result of an edit to hear who else is at work on the file. */
const NOTE_MS = 2_000;
/** How long a claim waits for the relay to answer, before it says that it does not know who else is at work on it. */
const ANSWER_MS = 2_000;
/** The relay answers every heartbeat: after a longer silence than this, what it was told meanwhile came late or not at all. */
const SILENCE_MS = HEARTBEAT_MS + 5_000;
const ENTRY = "omp-mesh";

/** A conversation may share only what all its repositories have in common. */
function sharedProjects({ repos }: RelayScope, checkout: Checkout | undefined): string[] {
	if (!checkout || checkout.unclear || checkout.anyones || !checkout.repos.length) return [];
	return (repos[checkout.repos[0]] ?? []).filter(project => checkout.repos.every(repo => repos[repo]?.includes(project)));
}

function eligible(record: SessionRecord): string[] {
	return record.held ? [] : (record.peerProjects ?? (record.peerProject ? [record.peerProject] : []));
}

interface PeerTarget {
	project: string;
	devices: readonly MailDevice[];
}
/** The status line's word for a connection that is not there, where `reconnecting` would mislead. */
const NOT_UP: Partial<Record<LinkState, string>> = { replaced: "open elsewhere", revoked: "removed", suspended: "suspended" };
/** The person's own name in an address, as the agent may write it: `me@web-app`, `me@laptop.1`. */
const OWN = "me@";
/** An address inside the arguments of a tool call: a path, a command or code. */
const ADDRESS_IN_CALL = /\b(?:agent|history):\/\/([a-z0-9-]+@[a-z0-9-]+(?:\.[0-9]+)?)/g;
/** An address of a teammate in a `read`. */
const REMOTE_READ = /^\s*(?:agent|history):\/\/([^/?#:\s]+@[^/?#:\s]+)/;

/** What the plugin writes into the conversation itself, so that a resumed or copied one still knows it. */
type Note = { record: SessionRecord } | { projectWake: string; projected?: true } | { asked: string; to: string; by: string } | { reply: string; to: string; by: string } | { answered: string } | { claims: readonly Claim[]; by: string } | { changed: readonly Change[]; by: string };

/** What a `write` that omp calls delivered did: the words for it, and what its card may say. */
export interface Sent {
	text: string;
	outcome: "unconfirmed" | "held" | "stored" | "sent";
}

/** Where a file is: its path from the top of the checkout at `root`. */
interface Place {
	repo: string;
	path: string;
	root: string;
}

interface Sending {
	envelope: SendEnvelope;
	/** Written without the person having typed since the message it answers arrived. */
	auto: boolean;
	/** The address as the agent wrote it. */
	written: string;
	firstAt: number;
	/** The send was reported as unanswered; whatever the relay says now is news. */
	late?: boolean;
	/** A reconnect waits for the project's fresh directory and presence before retrying sealed text. */
	retry?: boolean;
	settle(result: DeliveryState | { code: ErrorCode; retry_after_ms?: number } | "silent"): void;
}

export class Mesh {
	#pi: ExtensionAPI | undefined;
	readonly #root: string;
	readonly sessions: Sessions;
	readonly locals: LocalSessions;
	readonly publicRepos: PublicRepos;
	readonly #standIns = new StandIns((address, message) => this.#send(address, message));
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
	/** The omp session that was given the `mesh` tool. */
	#offered: ExtensionAPI | undefined;
	/** What this conversation and the person's others change and have claimed, and the changed files as they were noted last. */
	#doing = new Work();
	#changesNoted = "[]";
	/** The version of the plugin that waits for a restart, and the one the person was told of. */
	#update: string | undefined;
	#announced: string | undefined;
	/** When the list of who is on a project last came: ages in it are of then. */
	readonly #peersAt = new Map<string, number>();
	/** When the relay last said something to this conversation, while it showed it to others. */
	#heardAt = 0;
	/** The issue its branch names, which others see unless it is held, and the conversations it was said of that they are on it too. */
	#issue: Issue | undefined;
	/** Since when the issue is seen here: it may have been worked on for longer. */
	#issueSince = 0;
	readonly #sameIssue = new Set<string>();
	#store: RelayStore | undefined;
	#link: Link | undefined;
	#inbound: Inbound | undefined;
	#inbox: Inbox | undefined;
	/** Peer offers waiting only for the inbox slash command to leave omp's input bracket. */
	#deferredOffers = new Map<string, RelayFrameOf<"offer">>();
	#drainingOffers = false;
	#inboxExiting = false;
	#inboxExitToken = 0;
	#directory: PeerDirectory | undefined;
	#advertised: string[] = [];
	#policyBlock: PeerPolicyBlock | undefined;
	#stopPolicy: (() => void) | undefined;
	#peerBudget: PeerWakeBudget | undefined;
	#sealedMail: SealedMail | undefined;
	#opened = false;
	#address: string | undefined;
	#joined: string[] = [];
	#projects: string[] = [];
	#peers = new Map<string, Peer[]>();
	/** The person's own conversations listed since this one is on the relay, closed ones too, and a project each serves. */
	readonly #seen = new Map<string, string>();
	#devices: MeshDevice[] = [];
	/** False while the relay waits for another of the person's machines to vouch for this one. */
	#vouched = true;
	#landed: { items: RelayFrameOf<"landed">["items"]; at: number } = { items: [], at: 0 };

	/** Open questions of this conversation: message id to the address it went to. */
	readonly #asked = new Map<string, string>();
	/** Those of them that wait for a person: the question `there`, or what may answer it `here`. */
	readonly #held = new Map<string, "there" | "here">();
	/** Those of them the one asked has read, as the relay said. */
	readonly #read = new Set<string>();
	/** Those still open for this run only: a message came back that answered an older one, or them too. */
	readonly #repliedTo = new Set<string>();
	/** Those of them whose conversation was connected when last looked. */
	readonly #there = new Set<string>();
	/**
	 * Addresses this run sent an answer to. It asks nothing by the plugin's count, but omp's `wait` counts every message
	 * as one to be answered, and more may well follow: it waits for them like for an answer.
	 */
	readonly #followUps = new Set<string>();
	/** Answers this conversation sent, to hear what became of them: message id to address. */
	readonly #replies = new Map<string, string>();
	/** Why a message from here was last said to wait: the relay says it again with every connection and after every further try. */
	readonly #saidToWait = new Map<string, string>();
	/** Addresses as the agent has used them, `me@…` too, each an agent of omp's for as long as mail for it has a way. */
	readonly #aliases = new Set<string>();
	/** Whom the agent may be writing back to. */
	readonly #owed = new Owed();
	readonly #sending = new Map<string, Sending>();
	/** Messages not known to be read, by id: where each went and which of those written there it is. */
	readonly #written = new Map<string, { to: string; nth: number }>();
	/** How many were written to each address. */
	readonly #writes = new Map<string, number>();
	/** What `write` calls have to say and no result has shown yet. */
	#sent: (Sent & { to: string })[] = [];
	/** The tools the conversation is running: call id to name. */
	readonly #calls = new Map<string, string>();
	#asking = false;
	/** Said once that something failed; saying it every time would bury the session. */
	#troubled = false;
	/** What the agent is still to be told; `about`: the message it is true of, as long as it is. */
	#facts: { text: string; about?: string }[] = [];
	#told = "";
	/** The line about waiting messages now drawn above the composer. */
	#widget: string | undefined;
	#typedAt: number | undefined;
	/** omp still counts as streaming for a while after a run's last step; nothing can join it then. */
	#runOver = false;
	/** Before omp admits a submission, its input hooks can themselves wait on the relay. */
	#inputs = 0;
	#submittingUntil = 0;
	/** At most one project wake may be in omp's idle delivery window. */
	#projectWake: { id: string; from: string } | undefined;
	/** Native IRC cards kept out of model history unless their own wake reached the context hook. */
	readonly #withheld = new Set<string>();
	/** Hops of the message that caused what the agent does now; undefined after a person typed. */
	#cause: number | undefined;
	/** The run that cause belongs to is over: the next message that wakes the agent starts a count of its own. */
	#causeOver = false;
	#code: PromiseWithResolvers<{ id: string; secret: string }> | undefined;
	/** For the life of the process, like what omp journals. */
	readonly meter = new Meter(
		() => this.#counting(),
		error => this.#failed(error),
	);
	#courier: Courier | undefined;
	/** Whether this connection's relay asked for numbers. */
	#wanted = false;
	/** Newer omp-mesh release known to the relay (sent to owners only). */
	#relayUpdate: string | undefined;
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
	get relayUpdate(): string | undefined {
		return this.#relayUpdate;
	}
	get inbox(): Inbox | undefined {
		return this.#inbox;
	}
	get sessionId(): string {
		return this.#sessionId;
	}
	get waiting(): number {
		return this.#inbound?.waiting ?? 0;
	}
	/** Messages that wait in this conversation for the next prompt. */
	pending(): Pending[] {
		return this.#inbound?.pending() ?? [];
	}
	/** The oldest of what waits at the relay for this conversation's person, as the relay lists it. */
	waitingAtRelay(): readonly WaitingItem[] {
		return this.#inbound?.waitingAtRelay() ?? [];
	}

	/** What waits for the person's next prompt, in words. */
	waitingLine(count: number): string {
		const limited = [...this.pending().filter(one => one.limited), ...this.waitingAtRelay().filter(one => one.why === "rate")];
		return waitingText(count, new Set(limited.map(one => one.delivery)).size);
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
		// The same conversation joins a relay once more.
		if (ctx.sessionManager.getSessionId() === this.#sessionId) this.noteChanges();
		this.#leave(left);
		this.#pi = pi;
		const turn = ++this.#turn;
		this.#ctx = ctx;
		this.#opened = true;
		this.#sessionId = ctx.sessionManager.getSessionId();
		// What the conversation journaled before it was bound to a relay here is not that relay's to count.
		this.meter.baseline(ctx);
		if (unused) this.sessions.forget(this.#sessionId);
		this.#ready = this.#bind(ctx, turn, unused).catch(error => {
			// Without knowing what the conversation may do, it does nothing, and every guard stays up.
			this.#record = { relay: this.sessions.get(this.#sessionId)?.relay ?? null, held: { kind: "unknown", what: "omp-mesh could not start" } };
			this.notice(`omp-mesh is off here: ${error instanceof Error ? error.message : "it could not start"}`, "warning");
		});
	}

	/**
	 * On a worker thread, where omp puts subagents when there are many, there is no conversation of its own: the guards
	 * there follow the main thread's through the files both can read.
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
		if (found) this.hold(found);
	}

	/** Closes everything of the conversation, before anything of the next one exists. */
	#leave(farewell: "bye" | "retire"): void {
		this.#inbox?.close();
		this.#inbox = undefined;
		this.#resetDeferredOffers();
		this.#inbound?.close();
		this.#peerBudget?.close();
		this.#peerBudget = undefined;
		this.#sealedMail = undefined;
		this.#stopPolicy?.();
		this.#stopPolicy = undefined;
		this.#directory?.clear();
		this.#directory = undefined;
		this.#advertised = [];
		this.#policyBlock = undefined;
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
		this.#sent = [];
		this.#written.clear();
		this.#writes.clear();
		this.#calls.clear();
		this.#asked.clear();
		this.#held.clear();
		this.#saidToWait.clear();
		this.#read.clear();
		this.#repliedTo.clear();
		this.#there.clear();
		this.#followUps.clear();
		this.#replies.clear();
		this.#aliases.clear();
		this.#owed.clear();
		this.#peers.clear();
		this.#seen.clear();
		this.#devices = [];
		this.#vouched = true;
		this.#relayUpdate = undefined;
		this.#landed = { items: [], at: 0 };
		this.#facts = [];
		this.#told = "";
		this.#cause = undefined;
		this.#causeOver = false;
		this.#typedAt = undefined;
		this.#runOver = false;
		this.#submittingUntil = 0;
		this.#projectWake = undefined;
		this.#joined = [];
		this.#projects = [];
		this.#address = undefined;
		this.#checkout = undefined;
		this.#edited = undefined;
		this.#work = undefined;
		this.#issue = undefined;
		this.#sameIssue.clear();
		this.#doing = new Work();
		this.#changesNoted = "[]";
		this.#heardAt = 0;
		this.#link = undefined;
		this.#inbound = undefined;
		this.#store = undefined;
		this.#record = { relay: null };
		this.#showWaiting();
	}

	/** The files it changed are noted at the end of a run and when it is left, for the time it is resumed, and not with every edit. */
	noteChanges(): void {
		this.#doing.forget(root => !existsSync(root));
		const { changes } = this.#doing;
		const noted = JSON.stringify(changes);
		if (noted === this.#changesNoted) return;
		this.#changesNoted = noted;
		this.#note({ changed: changes, by: this.#sessionId });
	}

	close(farewell: "bye" | "retire"): void {
		this.noteChanges();
		this.#turn++;
		this.#leave(farewell);
		this.locals.withdraw();
		this.#published = undefined;
	}

	/** Forgets the relay. The conversation still holds what it heard there, so its guards stay as they were. */
	leaveRelay(): void {
		this.noteChanges();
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
		this.#withheld.clear();
		const notes = entries.flatMap(entry => (entry.type === "custom" && entry.customType === ENTRY ? [entry.data as Note] : []));
		const noted = notes.findLast((note): note is { record: SessionRecord } => "record" in note)?.record;
		for (const note of notes) {
			if ("projectWake" in note) {
				if (note.projected) this.#withheld.delete(note.projectWake);
				else this.#withheld.add(note.projectWake);
			}
			// A copy of the conversation did not ask what the original did: the relay would not know it.
			if ("asked" in note && note.by === this.#sessionId) this.#asked.set(note.asked, note.to);
			if ("reply" in note && note.by === this.#sessionId) this.#replies.set(note.reply, note.to);
			if ("answered" in note) {
				this.#asked.delete(note.answered);
				this.#replies.delete(note.answered);
			}
		}
		// Nor does a copy have what the original claimed and changed.
		const mine = notes.filter(note => "by" in note && note.by === this.#sessionId);
		const changed = mine.findLast((note): note is Extract<Note, { changed: unknown }> => "changed" in note)?.changed ?? [];
		this.#doing.restore(mine.findLast((note): note is Extract<Note, { claims: unknown }> => "claims" in note)?.claims ?? [], changed);
		this.#changesNoted = JSON.stringify(changed);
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
			record = { ...record, held: record.held ?? parent?.held };
			if (record.peerDevice) {
				const shared = parent?.relay === record.relay && parent.peerDevice === record.peerDevice ? eligible(parent) : [];
				record.peerProjects = eligible(record).filter(name => shared.includes(name));
			}
		}
		if (!record && stores.length > 0) {
			record = await this.#decide(cwd, checkout, stores, turn);
			if (turn !== this.#turn) return;
		}
		if (record) record = this.#withFolder(record);
		const store = stores.find(one => one.settings.key === record?.relay);
		const env = currentEnv();
		if (record && store && existsHere(store.settings, env)) {
			const { device } = store.settings;
			const shared = sharedProjects(store.scope(), checkout);
			// Never admit pre-upgrade histories, copies with unknown ancestry or a different enrollment's session.
			if (!record.peerDevice && !past.hasHistory && !parentSession && !entries.some(entry => entry.type === "custom_message")) {
				record = { ...record, peerDevice: device, peerProjects: shared };
			} else if (record.peerDevice) {
				const projects = record.peerDevice === device ? eligible(record).filter(name => shared.includes(name)) : [];
				record = { ...record, peerProjects: projects };
			}
		}
		// Without any relay there is nothing to remember: joining one later makes the next conversation the first to count.
		this.#record = record ?? { relay: null };
		if (record) this.#save();
		this.#publishLocal();
		if (store && existsHere(store.settings, env)) await this.#connect(store, turn);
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
		return decision.relay === null ? { relay: null, repos: [] } : { relay: decision.relay };
	}

	/** What another thread found stays. */
	#save(): void {
		const last = this.sessions.get(this.#sessionId);
		if (last?.held && !this.#record.held) this.#record = { ...this.#record, held: last.held };
		if (last?.peerProjects && this.#record.peerProjects) {
			this.#record.peerProjects = this.#record.peerProjects.filter(name => last.peerProjects?.includes(name));
		}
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

	/** By what is judged what a call reads; undefined for a conversation on no relay, or on one this machine has left. */
	holdScope(cwd: string): HoldScope | undefined {
		const relay = this.#store?.settings.key === this.#record.relay ? this.#store?.scope() : undefined;
		const turn = this.#turn;
		return relay && {
			cwd, repos: relay.repos, owners: relay.owners, publicRepos: this.publicRepos,
			heldBy: id => this.#heldBy(id, relay),
			observeRepo: repo => {
				if (turn === this.#turn) this.#narrow(relay.repos[repo] ?? []);
			},
		};
	}

	/** What another conversation of this machine has of somebody else's, by pid or session id. One that nothing is known of has nothing. */
	async #heldBy(id: string, relay: RelayScope): Promise<HoldReason | undefined> {
		const pid = Number(id);
		const session = (Number.isSafeInteger(pid) && pid > 0 ? this.locals.get(pid)?.sessionId : undefined) ?? id;
		const record = this.sessions.get(session);
		this.#narrow(record?.relay === relay.key && record.peerDevice === this.#record.peerDevice ? eligible(record) : []);
		if (!record) return undefined;
		if (record.relay !== null && record.relay !== relay.key) return { kind: "transcript", what: session };
		return record.held ?? repoReason(record.repos ?? [], { ...relay, publicRepos: this.publicRepos });
	}

	/**
	 * Why this conversation and that of another omp on this machine may not write to each other. One on no relay may with one
	 * on this machine's only relay, unless it worked in a repository of somebody else, or that is not known. With a second
	 * relay here it could pass on to the one what it heard from the other.
	 */
	async apart(pid: number): Promise<string | undefined> {
		const other = this.locals.get(pid);
		const own = this.#record.relay;
		const relay = other?.relay ?? null;
		const target = other && this.sessions.get(other.sessionId);
		// A local write has no signed project tag. A shared conversation must not become a bridge through one.
		const overlap = target && target.peerDevice === this.#record.peerDevice && relay === own &&
			eligible(target).length > 0 && eligible(target).every(project => eligible(this.#record).includes(project));
		if (this.#record.peerProject || target?.peerProject) return overlap ? undefined : otherRelayText(pid);
		// Before either conversation has shared text, preserve local mail and narrow the recipient first.
		const allow = () => {
			if (target?.peerProjects?.length && other && !overlap) this.sessions.restrict(other.sessionId);
			return undefined;
		};
		if (relay === own) return allow();
		const stores = own !== null && relay !== null ? [] : RelayStore.all(this.#root, () => {});
		if (stores.length !== 1 || stores[0].settings.key !== (own ?? relay)) return otherRelayText(pid);
		// The folder may have changed since it was last looked at.
		if (own === null) await this.#look();
		const outside = this.sessions.get(own === null ? this.#sessionId : (other?.sessionId ?? ""));
		if (!outside?.repos) return untoldText(pid);
		const theirs = await repoReason(outside.repos, { ...stores[0].scope(), publicRepos: this.publicRepos }, true);
		return theirs ? theirsText(own === null ? undefined : pid, theirs.kind === "repository" ? theirs.what : undefined) : allow();
	}

	/** Its record with the folder it is in now, where it is on record what it worked in before; the same one when that is no news. */
	#withFolder(record: SessionRecord): SessionRecord {
		const here = this.#checkout;
		const more = [...(here?.repos ?? []), ...(here?.anyones ? [here.root] : [])].filter(one => !record.repos?.includes(one));
		return record.repos && more.length > 0 ? { ...record, repos: [...record.repos, ...more] } : record;
	}

	/**
	 * Marks the conversation, and every later copy of it, once it read something of somebody else's: other people then see no
	 * branch or issue of it, and nothing of it is counted. Its messages go out as before (D53).
	 */
	hold(reason: HoldReason): void {
		if (!this.#record.relay || this.#record.held) return;
		this.#record = { ...this.#record, held: reason };
		this.#save();
		this.#publishLocal();
		this.#syncProjects();
		this.#syncPeers();
		this.#publishStatus();
		this.notice(`omp-mesh: this conversation ${holdText(reason)}. Others no longer see its branch or issue, and nothing of it is counted.`);
		this.#showStatus();
	}

	/** Undefined when there is nobody to ask. */
	async #confirm(title: string, message: string): Promise<boolean | undefined> {
		return this.#ctx?.hasUI ? this.#ctx.ui.confirm(title, message) : undefined;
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

	/**
	 * Gives the agent the `mesh` tool once the conversation is on a relay: anywhere else, and in a subagent, it could only
	 * say that it does not work. omp has no way to take a tool back, so it stays after leaving.
	 */
	#offerTool(): void {
		if (!this.#pi || this.#offered === this.#pi) return;
		this.#offered = this.#pi;
		registerTool(this.#pi, this);
	}

	async #connect(store: RelayStore, turn: number): Promise<void> {
		this.#store = store;
		this.#offerTool();
		this.#projects = this.#listed(store);
		const { settings } = store;
		const journal = new Journal(store.dir);
		journal.sweep();
		const key = agentKey(settings.key, this.#sessionId);
		let mail: ClientFrameOf<"hello">["mail"];
		try {
			const sealed = new SealedMail(store.dir, settings.key);
			const encryption_key = await sealed.publicKey();
			if (turn !== this.#turn) return;
			const sig = signStatement(store.deviceKey, ["mail-device", settings.key, settings.member, settings.device, settings.deviceName, store.deviceKey.publicKey, encryption_key]);
			this.#directory = new PeerDirectory(store.dir, settings.key, settings.member);
			this.#sealedMail = sealed;
			mail = { encryption_key, sig };
		} catch {
			if (turn !== this.#turn) return;
			this.notice("omp-mesh: this machine's project mail keys are unavailable. Messages to your own agents still work.", "warning");
		}
		if (this.#ctx && this.#mailProjects().length) {
			this.#stopPolicy = watchPeerPolicy(this.#ctx, reason => {
				if (turn !== this.#turn) return;
				this.#policyBlock = reason;
				this.#narrow([]);
			});
		}
		const link = new Link(store, {
			hello: () => {
				this.#advertised = this.#mailProjects();
				return { agentKey: key, projects: this.#projects, opened: this.#opened, mail, mail_projects: this.#advertised };
			},
			frame: frame => {
				if (turn === this.#turn) this.#frame(frame);
			},
			state: state => {
				if (turn === this.#turn) this.#linkChanged(state);
			},
			failed: error => this.#failed(error),
			lost: text => {
				if (turn === this.#turn) this.notice(text, "warning");
			},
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
		if (state === "revoked" || state === "version" || state === "untrusted" || state === "suspended") {
			const problem = this.#link?.problem;
			if (problem) this.notice(`omp-mesh: ${problem}`, "warning");
		}
		if (state === "replaced") this.notice("omp-mesh: this conversation is open in another omp, which has the connection now. Type here to take it back.");
		if (state !== "up") {
			this.#inbox?.close();
			this.#inbox = undefined;
			this.#resetDeferredOffers();
			this.#inbound?.disconnected();
			this.#directory?.clear();
			for (const [project, peers] of this.#peers) this.#peers.set(project, peers.filter(peer => peer.member === this.#store?.settings.member));
			this.#syncPeers();
			this.#courier?.reset();
			for (const to of [...this.#followUps, ...this.#asked.values()]) this.#standIns.expect(to, "later");
		}
		this.#publishLocal();
		this.#showStatus();
	}

	#frame(frame: RelayFrame): void {
		const now = Date.now();
		// A relay that restarted shows nobody until they are back, and it shows no machine that is not vouched for.
		if (frame.t === "welcome" || now - this.#heardAt > SILENCE_MS) this.#doing.unseen(this.#heardAt, now);
		if (frame.t === "welcome" ? frame.vouched : this.#vouched) this.#heardAt = now;
		switch (frame.t) {
			case "welcome": {
				const left = this.#joined.filter(project => !frame.joined.includes(project));
				if (left.length > 0) this.notice(`omp-mesh: you are no longer on ${left.join(", ")}. Its people and messages are not reached from here.`);
				for (const project of left) {
					for (const member of this.#directory?.listed(project) ?? []) this.#directory?.remove(project, member);
					this.#peers.delete(project);
				}
				if (!frame.vouched) this.#directory?.clear();
				this.#address = frame.address;
				this.#joined = frame.joined;
				this.#vouched = frame.vouched;
				if (!frame.inbox || !frame.vouched || left.length) this.#resetDeferredOffers();
				if (!frame.inbox || !frame.vouched) {
					this.#inbox?.close();
					this.#inbox = undefined;
				} else if (left.length) this.#inbox?.cancel();
				const link = this.#link;
				if (frame.inbox && frame.vouched && this.#inbound && this.#store && link)
					this.#inbox ??= new Inbox(this.#store.settings.member, request => link.send(request), this.#inbound);
				this.#relayUpdate = frame.relay_update;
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
			case "mail_directory":
				if (this.#vouched && this.#joined.includes(frame.project) && this.#projects.includes(frame.project) && this.#directory) {
					this.#directory.update(frame);
					if (this.#peers.has(frame.project)) this.#syncPeers();
				}
				break;
			case "presence":
				if (!this.#vouched || !this.#joined.includes(frame.project)) break;
				for (const member of this.#directory?.listed(frame.project) ?? []) {
					if (!frame.peers.some(peer => peer.member === member)) this.#directory?.remove(frame.project, member);
				}
				this.#peers.set(frame.project, frame.peers);
				this.#peersAt.set(frame.project, Date.now());
				for (const { member, conversations } of frame.peers) {
					if (member === this.#store?.settings.member) for (const { address } of conversations) this.#seen.set(address, frame.project);
				}
				this.#syncPeers();
				this.#retryProjectMail(frame.project);
				this.#compareIssues();
				this.#compareWork();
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
			case "inbox":
			case "preview":
			case "decision":
				if (this.#inbox?.receive(frame)) this.#noteInboxExit();
				if (frame.t === "inbox" && frame.request === undefined) this.#showWaiting();
				break;
			case "waiting":
				this.#inbound?.held(frame.count, frame.items);
				this.#showStatus();
				break;
			case "receipt":
				this.#receipt(frame.id, frame.state, frame.reason, frame.why, frame.timeout);
				break;
			case "offer": {
				const peer = frame.sender.member !== this.#store?.settings.member;
				if (!this.#inbox && peer) {
					this.#link?.send({ t: "ack", delivery: frame.delivery, attempt: frame.attempt, state: "refused", reason: "unsupported" });
					break;
				}
				// Foreign offer metadata cannot change which local question is waiting.
				if (frame.reply_to && !peer) this.#read.delete(frame.reply_to);
				if (peer && (frame.accepted || this.#inboxExiting)) this.#deferOffer(frame);
				else this.#inbound?.offer(frame);
				this.#showStatus();
				break;
			}
			case "grant":
				this.#inbound?.grant(frame);
				break;
			case "gone":
				this.#deferredOffers.delete(frame.delivery);
				this.#inbound?.gone(frame.delivery);
				break;
			case "landed":
				this.#landed = { items: frame.items, at: Date.now() };
				break;
			case "code":
				this.#code?.resolve(frame);
				break;
			case "pong":
				// One that answers an earlier status says nothing of what the relay learned since.
				if (this.#inbound?.pong()) this.#answerClaims();
				break;
		}
	}

	#resetDeferredOffers(): void {
		this.#deferredOffers = new Map();
		this.#drainingOffers = false;
		this.#inboxExiting = false;
		this.#inboxExitToken++;
	}

	/** Keep peer offers routed right after a policy/allow decision from bouncing while `/mesh inbox` exits. */
	#noteInboxExit(): void {
		const session = mainSession();
		if (!session || !isLocalAgentSession(session) || !session.hasAdmittedSubmission) return;
		const mark = ++this.#inboxExitToken;
		this.#inboxExiting = true;
		this.#later(
			within(session.waitForAdmittedSubmissions(), ACCEPT_MS).then(() => {
				if (this.#inboxExitToken === mark) this.#inboxExiting = false;
			}),
		);
	}

	/** The relay offers before or right after it answers an inbox decision. The command itself is an admitted submission
	 * (omp 19.8.9 agent-session.ts:4910-4924,11139,11466,12622). Let it leave before the ordinary idle check. */
	#deferOffer(offer: RelayFrameOf<"offer">): void {
		if (!this.#inbox) return;
		const session = mainSession();
		if (!session || !isLocalAgentSession(session) || !session.hasAdmittedSubmission) {
			this.#inbound?.offer(offer);
			return;
		}
		this.#deferredOffers.set(offer.delivery, offer);
		if (this.#drainingOffers) return;
		this.#drainingOffers = true;
		this.#later(this.#flushDeferredOffers(session, this.#deferredOffers));
	}

	async #flushDeferredOffers(session: { waitForAdmittedSubmissions(): Promise<void> }, queue: Map<string, RelayFrameOf<"offer">>): Promise<void> {
		try {
			const done = await within(session.waitForAdmittedSubmissions(), ACCEPT_MS);
			if (this.#deferredOffers !== queue) return;
			const offers = [...queue.values()];
			queue.clear();
			this.#inboxExiting = false;
			for (const offer of offers) {
				if (done === LATE) {
					this.#inbound?.cancelAuthorization(offer.delivery);
					this.#link?.send({ t: "ack", delivery: offer.delivery, attempt: offer.attempt, state: "released" });
				} else this.#inbound?.offer(offer);
			}
		} finally {
			if (this.#deferredOffers === queue) {
				this.#drainingOffers = false;
				this.#inboxExiting = false;
			}
		}
	}

	#newCatalog(store: RelayStore, payload: string, sig: string): void {
		const listed = this.#listed(store).length > 0;
		if (!store.setCatalog(payload, sig)) return this.#failed(new Error("the relay sent a list of projects it did not sign"));
		if (listed && this.#listed(store).length === 0) {
			this.notice(`omp-mesh: ${store.label} no longer lists this repository. This conversation stays connected until /new, and others no longer see its branch and issue.`);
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
		this.#noteUpdate();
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

	/** Tells the person once of a version that was installed while this omp runs. */
	#noteUpdate(): void {
		const waiting = this.#store && waitingVersion();
		if (waiting === this.#update) return;
		this.#update = waiting;
		this.#showStatus();
		if (!waiting || waiting === this.#announced) return;
		this.#announced = waiting;
		this.notice(`omp-mesh ${waiting} is installed, and this omp still runs ${RUNNING}. /restart loads it and goes on with this conversation.`);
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

	/** What the person's other conversations work on. One on two projects is listed twice, and a repository of one only once. */
	#others(): Other[] {
		type Seen = { work: Map<string, WorkItem>; idle_s?: number };
		const others = new Map<string, Seen>();
		// Only the projects it is on now: of one it left, no list comes any more.
		for (const project of this.#joined) {
			for (const { address, work = [], issue, idle_s } of this.#peersNow(project).find(peer => peer.member === this.#store?.settings.member)?.conversations ?? []) {
				if (address === this.#address) continue;
				const other: Seen = others.get(address) ?? { work: new Map() };
				for (const item of work) other.work.set(JSON.stringify([item.repo, item.claimed, item.issue, item.paths]), item);
				if (issue && !work.some(item => item.claimed && item.repo === issue.repo && item.issue === issue.number)) other.work.set(`${issue.repo} ${issue.number}`, { repo: issue.repo, claimed: false, issue: issue.number, since_s: 0, paths: [] });
				if (idle_s !== undefined) other.idle_s = idle_s;
				others.set(address, other);
			}
		}
		return [...others].map(([address, { work, idle_s }]) => ({ address, work: [...work.values()], idle_s }));
	}

	/** Who is on a project, with the time since the relay said so added to every age: it sends a list only when something changes. */
	#peersNow(project: string): Peer[] {
		const later = Math.floor((Date.now() - (this.#peersAt.get(project) ?? Date.now())) / 1000);
		const age = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds + later);
		return (this.#peers.get(project) ?? []).map(peer => ({
			...peer,
			conversations: peer.conversations.map(one => ({
				...one,
				typed_ago_s: age(one.typed_ago_s),
				idle_s: age(one.idle_s),
				work: one.work?.map(item => ({ ...item, since_s: item.since_s + later })),
			})),
		}));
	}

	/** Tells of a claim somebody else made on what this conversation is at work on. It starts no run. */
	#compareWork(): void {
		// Nobody sees the issue of a held conversation, so whoever claims it does not know to ask: this one has to.
		const since = this.#record.held ? Number.POSITIVE_INFINITY : this.#issueSince;
		for (const meeting of this.#doing.learn(this.#others(), this.#issue && { ...this.#issue, since }, this.#address)) {
			const text = claimMetText(meeting, this.known(meeting.item));
			this.#tell(text);
			this.notice(`omp-mesh: ${text}`);
		}
	}

	/**
	 * What a model may read of an entry: those of its paths that this conversation claimed itself or that exist in a
	 * checkout of the repository it works in, since names somebody else made up would be text of theirs, and the repository
	 * where there is more than one, from the signed list.
	 */
	known({ repo, paths }: Pick<WorkItem, "repo" | "paths">): Known {
		const roots = new Set([...[this.#work, this.#checkout].flatMap(checkout => (checkout?.repos.includes(repo) ? [checkout.root] : [])), ...this.#doing.roots(repo)]);
		const own = this.#doing.claims.filter(claim => claim.repo === repo).flatMap(claim => claim.paths);
		const here = (path: string) => path === "." || own.some(mine => mine === path || mine.startsWith(`${path}/`)) || [...roots].some(root => existsSync(join(root, path)));
		const listed = Object.keys(this.#store?.scope().repos ?? {});
		return { paths: paths.filter(here), ...(listed.length > 1 && listed.includes(repo) ? { repo } : {}) };
	}

	/** What the others see of this conversation's work. */
	work(): WorkItem[] {
		const listed = this.#store?.scope().repos ?? {};
		return this.#store ? this.#doing.items().filter(({ repo }) => Object.hasOwn(listed, repo)) : [];
	}

	/** Where a file is: its repository, of those of this conversation's projects, and its path there; the checkout may not have it yet. */
	async #place(file: string, cwd: string): Promise<Place | undefined> {
		if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(file)) return undefined;
		const target = await realish(resolve(cwd, expandHome(file)));
		const checkout = await checkoutOf(target);
		if (!checkout || !this.#serves(checkout)) return undefined;
		const repo = checkout.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		const path = relative(checkout.root, target).split(sep).join("/") || ".";
		return repo !== undefined && isRepoPath(path) ? { repo, path, root: checkout.root } : undefined;
	}

	/**
	 * An agent of this conversation has changed these files. Returns what a subagent should know of who else is at work on
	 * them; the main one is told as of anything else. When it takes too long to find out where they are, the next change
	 * says it.
	 */
	async changedFiles(files: readonly string[], cwd: string, main: boolean): Promise<string | undefined> {
		if (!this.#store) return undefined;
		const turn = this.#turn;
		const record = (places: readonly (Place | undefined)[]) => {
			const known = places.filter(place => place !== undefined);
			if (turn !== this.#turn || known.length === 0) return;
			for (const { repo, path, root } of known) this.#doing.changed(repo, path, root);
			this.#publishStatus();
		};
		const found = Promise.all(files.map(file => this.#place(file, cwd)));
		const places = await within(found, NOTE_MS);
		if (places === LATE) this.#later(found.then(record));
		if (places === LATE || turn !== this.#turn) return undefined;
		this.#compareWork();
		const notes = places.flatMap(place => {
			if (!place) return [];
			const { met, hint } = this.#doing.note(place.repo, place.path, main);
			return [...(hint ? [claimFirstText] : []), ...(met.length > 0 ? [changingText(place.path, met, main)] : [])];
		});
		record(places);
		if (!main) return notes.join("\n") || undefined;
		for (const note of notes) this.#tell(note);
		return undefined;
	}

	/** The `mesh` tool. An issue belongs to the repository of the paths beside it, else to the one the agent works in. */
	async claim(issue: number | undefined, files: readonly string[], cwd: string): Promise<string> {
		const turn = this.#turn;
		if (!this.#store) return NO_RELAY_HERE;
		const claims = await this.#named(issue, files, cwd);
		if (turn !== this.#turn) return LEFT_MEANWHILE;
		if (typeof claims === "string") return claims;
		const current = await this.#current();
		if (turn !== this.#turn) return LEFT_MEANWHILE;
		if (!this.#doing.fits(claims)) return TOO_MANY_CLAIMS;
		this.#compareWork();
		const met = claims.flatMap(claim => this.#doing.claim(claim, current));
		this.#keepClaims();
		return claimedText(claims, met.map(meeting => ({ meeting, known: this.known(meeting.item) })), current);
	}

	/** Whether the relay answers now, and so what is known of the others is what it knows. A connection can be dead for a while before that shows. */
	async #current(): Promise<boolean> {
		if (this.linkState !== "up" || !this.#vouched || !this.#inbound) return false;
		this.#publishStatus();
		return (await within(this.#inbound.answered(), ANSWER_MS)) === true;
	}

	/** The relay answers: says what the answer to a claim could not say without it. */
	#answerClaims(): void {
		if (!this.#vouched || !this.#doing.claims.some(({ unanswered }) => unanswered)) return;
		this.#compareWork();
		const met = this.#doing.answers();
		this.#keepClaims();
		if (met.length === 0) return;
		const text = claimAnsweredText(met.map(meeting => ({ meeting, known: this.known(meeting.item) })));
		this.#tell(text);
		this.notice(`omp-mesh: ${text}`);
	}

	async release(issue: number | undefined, files: readonly string[], cwd: string): Promise<string> {
		const turn = this.#turn;
		if (!this.#store) return NO_RELAY_HERE;
		// A number alone is that issue in any repository: the agent may be at work in another one by now.
		const claims = files.length === 0 ? [issue === undefined ? undefined : { issue, paths: [] }] : await this.#named(issue, files, cwd);
		if (turn !== this.#turn) return LEFT_MEANWHILE;
		if (typeof claims === "string") return claims;
		this.#compareWork();
		const done = claims.map(claim => this.#doing.release(claim));
		this.#keepClaims();
		return releasedText(done.flatMap(({ released }) => released), [...new Set(done.flatMap(({ ran }) => ran))]);
	}

	/** What the tool was asked for, by repository, or why that cannot be. */
	async #named(issue: number | undefined, files: readonly string[], cwd: string): Promise<Omit<Claim, "at">[] | string> {
		const places = await Promise.all(files.map(file => this.#place(file, cwd)));
		const byRepo = new Map<string, string[]>();
		for (const [n, place] of places.entries()) {
			if (!place) return notOursText(files[n]);
			byRepo.set(place.repo, [...(byRepo.get(place.repo) ?? []), place.path]);
		}
		const claims: Omit<Claim, "at">[] = [...byRepo].map(([repo, paths]) => ({ repo, paths }));
		if (issue !== undefined) {
			const listed = this.#store?.scope().repos ?? {};
			const repo = claims[0]?.repo ?? (this.#work ?? this.#checkout)?.repos.find(one => Object.hasOwn(listed, one));
			if (repo === undefined) return notOursText(cwd);
			if (claims[0]) claims[0] = { ...claims[0], issue };
			else claims.push({ repo, issue, paths: [] });
		}
		return claims.length > 0 ? claims : CLAIM_WHAT;
	}

	#keepClaims(): void {
		this.#note({ claims: this.#doing.claims, by: this.#sessionId });
		this.#publishStatus();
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
		if (!work?.branch || work.root === this.#checkout?.root) return undefined;
		const repo = work.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		return repo === undefined ? undefined : issueOf(work.branch, repo);
	}

	/** The folder can change without an event, and the branch always does. */
	async #look(): Promise<void> {
		const turn = this.#turn;
		const cwd = this.#ctx?.sessionManager.getCwd();
		if (!cwd) return;
		if (!this.#store) {
			// By what is on record: a conversation that is being opened or closed looks here as if it were on no relay.
			const record = this.sessions.get(this.#sessionId);
			if (!record?.repos) return;
			const checkout = await checkoutOf(cwd);
			if (turn !== this.#turn) return;
			this.#checkout = checkout;
			const next = this.#withFolder(record);
			if (next === record) return;
			this.#record = next;
			this.#save();
			return;
		}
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
		// Own-agent messages follow the original conversation, but project mail cannot follow it out of scope.
		this.#narrow(sharedProjects(this.#store.scope(), this.#checkout), false);
		const changed = names.length > 0 && names.join() !== this.#projects.join();
		if (changed) this.#projects = names;
		const mail = this.#mailProjects();
		if (!changed && this.#advertised.join() === mail.join()) return;
		this.#advertised = mail;
		this.#link?.send({ t: "projects", names: this.#projects, mail_projects: mail });
		this.#publishLocal();
		this.#syncPeers();
	}

	#publishStatus(): void {
		this.#heed();
		// A pause ends a model loop, not the run (omp 19.8.9 agent-session.ts:7496-7523,7718-7737).
		const session = mainSession();
		const state = session?.runStartedAt !== undefined || (!this.#runOver && session?.isStreaming) ? "busy" : "idle";
		const typed_ago_s = this.#typedAt === undefined ? undefined : Math.max(0, Math.floor((Date.now() - this.#typedAt) / 1000));
		const branch = this.#checkout?.branch;
		const repo = this.#checkout?.repos.find(one => Object.hasOwn(this.#store?.scope().repos ?? {}, one));
		// The branch is not what the agent works on while that is in another checkout, whether or not the branch there names an issue.
		const here = branch && repo && isBranch(branch) && (!this.#work || this.#work.root === this.#checkout?.root);
		const elsewhere = this.#issueElsewhere();
		const work: { branch?: string; issue?: Issue } = elsewhere ? { issue: elsewhere } : here ? { branch, issue: issueOf(branch, repo) } : {};
		this.#doing.forget(root => !existsSync(root));
		const doing = this.work();
		// A branch is free text an agent can choose, so a held conversation publishes neither it nor its issue.
		if (this.#link?.send({ t: "status", state, typed_ago_s, ...(this.#record.held ? { private: true } : work), ...(doing.length > 0 ? { work: doing } : {}) })) this.#inbound?.statusSent();
		if (work.issue?.repo !== this.#issue?.repo || work.issue?.number !== this.#issue?.number) {
			this.#sameIssue.clear();
			this.#issueSince = Date.now();
		}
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

	/** Narrow the shared context independently of whether the person's own agents can still communicate. */
	#narrow(allowed: readonly string[], publish = true): void {
		const before = eligible(this.#record);
		if (!before.length || before.every(project => allowed.includes(project))) return;
		this.#record = { ...this.#record, peerProjects: before.filter(project => allowed.includes(project)) };
		this.#save();
		if (publish) this.#syncProjects();
	}

	#sharedWith(project: string): void {
		if (this.#record.peerProject === project) return;
		this.#record = { ...this.#record, peerProject: project, peerProjects: [project] };
		this.#save();
		this.#syncProjects();
	}

	peerPolicyBlock(): PeerPolicyBlock | undefined {
		return this.#policyBlock;
	}

	/** Projects this session can advertise, before the relay applies the person's current grants. */
	#mailProjects(): string[] {
		if (!this.#directory || !this.#ctx || this.#record.held || !eligible(this.#record).length) return [];
		if ((this.#policyBlock ??= peerPolicyBlock(this.#ctx))) {
			this.#narrow([], false);
			return [];
		}
		const saved = this.sessions.get(this.#sessionId);
		if (!saved || saved.peerDevice !== this.#store?.settings.device || saved.relay !== this.#record.relay) return [];
		const projects = eligible(saved);
		return eligible(this.#record).filter(project => this.#projects.includes(project) && projects.includes(project));
	}

	#activeMail(): string[] {
		return this.#inbox ? this.#mailProjects().filter(project => this.#joined.includes(project)) : [];
	}

	peerMailEnabled(): boolean {
		return this.#activeMail().length > 0;
	}

	recoveryDirectory(): PeerDirectory | undefined {
		return this.peerMailEnabled() ? this.#directory : undefined;
	}

	unverifiedMembers(): string[] {
		return [...new Set(this.#activeMail().flatMap(project => this.#directory?.unverified(project) ?? []))];
	}

	/** Keep read-only presence in /mesh, but never offer an unverified address to the model. */
	roster(view: "agents" | "person" = "agents"): Roster | undefined {
		if (!this.#store || !this.#address) return undefined;
		const { member } = this.#store.settings;
		const peerMail: string[] = [];
		let github: Peer["github"];
		const active = this.#activeMail();
		const joined = this.#joined.map(project => ({
			project,
			peers: this.#peersNow(project).map(peer => {
				const own = peer.member === member;
				if (own) github ??= peer.github;
				const devices = !own && active.includes(project) ? this.#directory?.devices(project, peer.member) : undefined;
				if (devices?.length) peerMail.push(`${peer.member}@${project}`);
				const conversations = peer.conversations.filter(one => {
					if (one.address === this.#address) return false;
					const parsed = parseAddress(one.address);
					if (parsed?.kind !== "conversation" || parsed.member !== peer.member) return false;
					if (own || (one.mail && devices?.some(device => device.name === parsed.device))) return true;
					if (view === "agents") return false;
					one.mail = undefined;
					return true;
				});
				return { member: peer.member, github: peer.github, conversations };
			}).filter(peer => peer.member !== member || peer.conversations.length > 0),
		}));
		return { self: this.#address, member, github, joined, peerMail };
	}

	/** A person address may wait for any verified machine; an exact address never follows them to another one. */
	#peerTarget(address: string, selected?: string): PeerTarget | undefined {
		const parsed = parseAddress(address);
		if (!parsed || parsed.kind === "anyone" || parsed.member === this.#store?.settings.member) return;
		for (const project of this.#activeMail()) {
			if (selected !== undefined && selected !== project) continue;
			if (parsed.kind === "person" && parsed.project !== project) continue;
			const peer = this.#peers.get(project)?.find(one => one.member === parsed.member);
			const devices = this.#directory?.devices(project, parsed.member);
			if (!peer || !devices?.length) continue;
			if (parsed.kind === "person") return { project, devices };
			if (!peer.conversations.some(one => one.address === address && one.mail)) continue;
			const device = devices.find(one => one.name === parsed.device);
			if (device) return { project, devices: [device] };
		}
		return undefined;
	}

	#syncPeers(): void {
		const roster = this.roster();
		const member = this.#store?.settings.member ?? "";
		const addresses = new Set<string>();
		for (const to of [...this.#asked.values(), ...this.#owed.keys(), ...this.#followUps]) {
			if (reachable(this.#real(to), member)) addresses.add(to);
		}
		// Only what can be written to is an agent here: an address that always fails is not offered.
		for (const { project, peers } of roster?.joined ?? []) {
			addresses.add(`${member}@${project}`);
			for (const peer of peers) {
				const person = `${peer.member}@${project}`;
				if (peer.member !== member && !roster?.peerMail?.includes(person)) continue;
				addresses.add(person);
				for (const { address } of peer.conversations) addresses.add(address);
			}
		}
		if (this.#address) addresses.delete(this.#address);
		for (const written of this.#aliases) {
			const real = this.#real(written);
			if (addresses.has(real) || this.#seen.has(real)) addresses.add(written);
		}
		this.#standIns.keep(addresses);
		for (const [id, to] of this.#asked) {
			if (this.#sending.has(id)) continue;
			if (this.#online(this.#real(to))) this.#there.add(id);
			// Told before the wait ends, so that it is read with what omp says.
			else if (this.#there.delete(id) && !this.#held.has(id)) this.#tell(goneText(to), id);
		}
		for (const to of new Set([...this.#followUps, ...this.#asked.values()])) this.#expect(to);
		this.#showStatus(roster);
	}

	/**
	 * What omp's `wait` should expect of one asked, over everything open to it at once: soon while anything may still come
	 * by itself, later when a person has to act or nobody is there, ended when all it was asked is read and its run over.
	 */
	#expect(to: string): void {
		const there = this.#at(this.#real(to));
		const online = there.some(one => one.state !== "away");
		const busy = there.some(one => one.state === "busy");
		const answers = new Set<"soon" | "later" | "ended">();
		if (this.#followUps.has(to)) answers.add(online ? "soon" : "later");
		for (const [id, at] of this.#asked) {
			if (at !== to || this.#sending.has(id)) continue;
			answers.add(!online || this.#held.has(id) ? "later" : this.#read.has(id) && !busy ? "ended" : "soon");
		}
		const answer = (["soon", "later", "ended"] as const).find(one => answers.has(one));
		if (answer) this.#standIns.expect(to, answer);
	}

	/** The conversations the relay lists at this address, this one aside. */
	#at(address: string): Peer["conversations"] {
		const parsed = parseAddress(address);
		if (!parsed || parsed.kind === "anyone") return [];
		const own = parsed.member === this.#store?.settings.member;
		const target = own ? undefined : this.#peerTarget(address);
		if (!own && !target) return [];
		const there: Peer["conversations"] = [];
		for (const [project, peers] of this.#peers) {
			if (target && target.project !== project) continue;
			if (parsed.kind === "person" && parsed.project !== project) continue;
			for (const peer of peers) {
				if (peer.member !== parsed.member) continue;
				for (const one of peer.conversations) {
					if (one.address === this.#address || (parsed.kind === "conversation" && one.address !== address)) continue;
					if (target && !(one.mail && target.devices.some(device => one.address.startsWith(`${peer.member}@${device.name}.`)))) continue;
					there.push(one);
				}
			}
		}
		return there;
	}

	/** Whether someone is connected at this address now; a lost connection is not. */
	#online(address: string): boolean {
		return this.#at(address).some(one => one.state !== "away");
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
		this.#tellUnshown();
		const facts = this.takeFacts();
		const parts = [...(line !== this.#told ? [line] : []), ...(facts ? [facts] : [])].filter(Boolean);
		this.#told = line;
		return parts.length ? parts.join("\n") : undefined;
	}

	/** What became of the agent's messages, for a run that is going on. Only the plugin's own sentences. */
	takeFacts(): string | undefined {
		if (this.#facts.length === 0) return undefined;
		const facts = this.#facts.map(fact => fact.text).join("\n");
		this.#facts = [];
		return facts;
	}

	/** A newer fact about a message takes the place of one not yet told. */
	#tell(text: string, about?: string): void {
		if (about) this.#retract(about);
		if (!this.#facts.some(fact => fact.text === text)) this.#facts.push({ text, about });
	}

	/** What was to be told of this message is not true any more. */
	#retract(about: string): void {
		this.#facts = this.#facts.filter(fact => fact.about !== about);
	}

	/** A write no `write` result showed, as from `eval` or a shell: what became of it is told as a fact. */
	#tellUnshown(): void {
		for (const { text } of this.#sent) this.#tell(text);
		this.#sent = [];
	}

	/**
	 * Gives omp an agent for each address a tool call is about to write to or read that it has none for, so that every way
	 * of writing to it reaches the relay: `me@…`, and a conversation of the person's that is no longer listed, because it is
	 * closed or was cut off.
	 */
	alias(input: Record<string, unknown>): void {
		const member = this.#store?.settings.member;
		if (!member) return;
		for (const text of [input.path, input.command, input.code]) {
			if (typeof text !== "string") continue;
			for (const [, written] of text.matchAll(ADDRESS_IN_CALL)) {
				const real = this.#real(written);
				if (!this.#standIns.has(real)) {
					if (!this.#seen.has(real) || real === this.#address) continue;
					this.#standIns.add(real);
				}
				// Kept also when the list changes before the call gets to its write.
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
		const parsed = parseAddress(real);
		const own = this.#joined.map(project => `${member}@${project}`);
		const refused = (why: string) => `omp-mesh: not sent: ${why}`;
		if (parsed && !reachable(real, member) && !this.#peerTarget(real)) {
			const there = parsed.kind === "anyone" && this.#joined.includes(parsed.project);
			return refused(there ? somebodyElseText(written, `${member}@${parsed.project}`) : PROJECT_MAIL_UNAVAILABLE);
		}
		// Without a connection yet, or on a worker thread, nothing was ever listed: that says nothing about an address.
		if (this.#joined.length === 0) return undefined;
		if (!parsed) return this.#meantForTeammate(written) ? refused(noAddressText(written, own)) : undefined;
		if (real === this.#address) return refused(ownAddressText(written, own));
		if (this.#seen.has(real) || this.#standIns.has(real)) return undefined;
		if (parsed.kind === "person") return this.#joined.includes(parsed.project) ? undefined : refused(noAddressText(written, own));
		// It takes only what is signed for a project it serves, and which that is nobody here knows.
		return refused(neverSeenText(written, own));
	}

	/** Whether a word that is no address, and names no agent of omp's, was meant for a teammate: a name the relay knows. */
	#meantForTeammate(written: string): boolean {
		const word = written.toLowerCase();
		if (AgentRegistry.global().list().some(agent => agent.id.toLowerCase() === word)) return false;
		if (word.includes("@") || word === "me") return true;
		const machine = word.replace(/\.[0-9]+$/, "");
		return (
			this.#joined.includes(word) ||
			machine === this.#store?.settings.deviceName ||
			this.#devices.some(device => device.name === machine) ||
			[...this.#peers.values()].some(peers => peers.some(peer => peer.member === word))
		);
	}

	/** What to answer in place of a `read` of a teammate's conversation. */
	remoteRead(path: string, main: boolean): string | undefined {
		const address = REMOTE_READ.exec(path)?.[1];
		return address !== undefined && isTeammate(address) ? remoteReadText(address, main) : undefined;
	}

	toolStarted(callId: string, tool: string): void {
		this.#calls.set(callId, tool);
		this.#inbound?.toolStarted(callId, tool);
	}
	toolEnded(callId: string): void {
		const tool = this.#calls.get(callId);
		this.#calls.delete(callId);
		if (tool !== "write" && ![...this.#calls.values()].includes("write")) this.#tellUnshown();
		this.#inbound?.toolEnded(callId);
	}
	stepStarted(): void {
		this.#calls.clear();
		this.#inbound?.stepStarted();
	}
	runStarted(): void {
		this.#doing.runStarted();
		this.#submittingUntil = 0;
		this.#runOver = false;
		this.meter.runStarted();
		this.#publishLocal();
	}
	/** `willContinue`: omp goes on by itself. */
	runEnded(willContinue: boolean): void {
		// One that goes on may have taken a message from omp's queue already and not shown it yet: that one is not lost.
		this.#runOver = !willContinue;
		this.meter.runEnded(willContinue);
		if (!willContinue) {
			this.#submittingUntil = 0;
			this.#causeOver = true;
			this.meter.tally.freeze();
			this.#sendNumbers();
			this.noteChanges();
		}
		this.#publishLocal();
		// No `wait` asks about them any more.
		if (!willContinue) for (const id of this.#repliedTo) this.#close(id, true);
		for (const to of this.#followUps) if (!this.#open(to)) this.#standIns.expect(to, "none");
		this.#followUps.clear();
		if (!willContinue) this.#owed.runEnded();
		this.#inbound?.runEnded();
	}

	/** The status line is gone on a narrow screen and while the agent works; what waits is also drawn above the composer. */
	#showWaiting(): void {
		const waiting = this.waiting;
		// The relay counts for all of the person's conversations, and lists only the oldest.
		const listed = new Set([...this.pending(), ...this.waitingAtRelay()].map(one => one.delivery));
		const shows = listed.size >= waiting ? ". /mesh shows them" : "";
		const inbox = this.#inbox?.count;
		const due = waiting > 0 ? `${this.waitingLine(waiting)}${shows}` : "";
		const text = inbox || due ? `mesh: ${[inbox && `${inbox} in /mesh inbox`, due].filter(Boolean).join(" · ")}` : undefined;
		if (text === this.#widget || !this.#ctx?.hasUI) return;
		this.#widget = text;
		this.#ctx.ui.setWidget(ENTRY, text === undefined ? undefined : [text]);
	}

	#showStatus(roster?: Roster): void {
		this.#showWaiting();
		if (!this.#ctx?.hasUI) return;
		if (!this.#store) return this.#ctx.ui.setStatus(ENTRY, undefined);
		const conversations = (roster ?? this.roster())?.joined.flatMap(({ peers }) => peers.flatMap(peer => peer.conversations.filter(one => one.state !== "away").map(one => one.address))) ?? [];
		const there = new Set(conversations).size;
		const up = `${there} agent${there === 1 ? "" : "s"} here`;
		const state = this.linkState === "up" ? (this.#vouched ? up : "not vouched for, see /mesh") : ((this.linkState && NOT_UP[this.linkState]) ?? "reconnecting");
		const project = this.#joined[0] ?? this.#projects[0] ?? "";
		const extra = [...(this.#record.held ? ["branch hidden"] : []), ...(this.waiting ? [`${this.waiting} waiting`] : []), ...(this.#update ? [`/restart for ${this.#update}`] : [])];
		this.#ctx.ui.setStatus(ENTRY, `mesh ${project} · ${[state, ...extra].join(" · ")}`);
	}

	/** The way out for everything an agent writes to a teammate. Throws the words the agent reads. */
	async #send(to: string, message: IrcMessage): Promise<void> {
		if (message.broadcast) throw new Error("teammates do not get messages to all; write to one of them");
		if (message.from !== "Main" || message.wakeRelay) throw new Error("only the main agent writes to teammates. Tell it what you need to know");
		const real = this.#real(to);
		const own = reachable(real, this.#store?.settings.member ?? "");
		const peer = own ? undefined : this.#peerTarget(real);
		if (!own && !peer) throw new Error(`not sent: ${PROJECT_MAIL_UNAVAILABLE}`);
		if (peer && message.progress) throw new Error(`not sent: ${PROJECT_MAIL_TEXT_ONLY}`);
		// What the model has read by now; what it wrote cannot follow anything else.
		await this.#inbound?.settle();
		const owed = this.#owed.to(real);
		const parsed = parseAddress(real);
		// A conversation takes only what is written for a project it serves: one it is listed on, or the one its question
		// was signed for. The relay's own word of where the asker works is not used.
		const project = peer?.project ??
			(parsed && parsed.kind !== "conversation"
				? parsed.project
				: (owed?.project ?? this.#joined.find(one => this.#peers.get(one)?.some(peer => peer.conversations.some(there => there.address === real))) ?? this.#seen.get(real) ?? this.#joined[0] ?? this.#projects[0]));
		if (!project) throw new Error("not sent: this conversation is on no project of the relay");
		const state = await this.#deliver(
			{
				id: isUuid(message.id) ? message.id : crypto.randomUUID(),
				kind: message.progress ? "progress" : "message",
				to: real,
				project,
				// Half a character, as a cut emoji leaves behind, cannot be signed and checked as written.
				body: message.body.toWellFormed(),
				reply_to: own ? owed?.id : undefined,
				hops: this.#cause === undefined ? 0 : Math.min(this.#cause + 1, MOST_HOPS),
			},
			to,
		);
		const online = this.#online(real);
		const coming = state.state !== "held" && online ? "soon" : "later";
		const nth = (this.#writes.get(real) ?? 0) + 1;
		this.#writes.set(real, nth);
		this.#written.set(state.id, { to: real, nth });
		// A progress note is not what the other message gets back.
		if (!message.progress) this.#owed.wrote(real, owed);
		if (message.progress) {
			// Followed so that its sender hears when it waits.
			this.#replies.set(state.id, to);
		} else if (owed?.open) {
			this.#replies.set(state.id, to);
			if (peer) this.#note({ reply: state.id, to, by: this.#sessionId });
			this.#followUps.add(to);
			if (!this.#open(to)) this.#standIns.expect(to, coming);
		} else {
			this.#asked.set(state.id, to);
			this.#note({ asked: state.id, to, by: this.#sessionId });
			if (state.state === "held") this.#held.set(state.id, "there");
			if (online) this.#there.add(state.id);
			// What the relay has not stored yet is not part of what is open there.
			if (this.#sending.has(state.id)) this.#standIns.expect(to, coming);
			else this.#expect(to);
		}
		const outcome = state.state === "unanswered" ? "unconfirmed" : state.state === "held" ? "held" : online ? "sent" : "stored";
		this.#sent.push({ to, text: sentText(to, state.state, online, message.progress === true, !!peer), outcome });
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
	takeSent(address: string): Sent | undefined {
		// What `eval` writes shows its words to nobody: they are told once it has run.
		if ([...this.#calls.values()].includes("eval")) return undefined;
		const at = this.#sent.findLastIndex(sent => sent.to === address);
		return at < 0 ? undefined : this.#sent.splice(at, 1)[0];
	}

	/**
	 * Checks, signs and stores one message at the relay. `written`: the address as the agent wrote it. `unanswered`: the
	 * relay has not said that it stored it.
	 */
	async #deliver(draft: Omit<SendEnvelope, "from" | "sent_at" | "sig">, written: string): Promise<{ id: string; state: DeliveryState | "unanswered" }> {
		const store = this.#store;
		const sealed = this.#sealedMail;
		if (!store) throw new Error("not sent: this conversation has no relay");
		const own = reachable(draft.to, store.settings.member);
		const peer = own ? undefined : this.#peerTarget(draft.to, draft.project);
		if (!own && (!peer || !sealed)) throw new Error(`not sent: ${PROJECT_MAIL_UNAVAILABLE}`);
		if (Buffer.byteLength(draft.body) > MAX_BODY_BYTES) throw new Error(`not sent: ${refusedText(draft.to, "too_large")}`);
		const secrets = secretsIn(draft.body);
		if (secrets.length) {
			this.meter.secret();
			throw new Error(`not sent: it contains what looks like a secret (${secrets.join(", ")}). Leave it out`);
		}
		const down = () => new Error(`not sent: ${this.#link?.problem ?? "the relay is not reachable right now. Nothing was stored; try again later or go on without it"}`);
		const link = this.#link;
		const from = this.#address;
		if (link?.state !== "up" || !from) throw down();
		const { id, kind, to, project, reply_to, hops } = draft;
		let body = draft.body;
		if (peer && sealed) {
			try {
				body = await sealed.sealFor(peer.devices, body, { id, from, to, project });
			} catch {
				throw new Error(`not sent: ${PROJECT_MAIL_ENCRYPTION_FAILED}`);
			}
			const current = this.#peerTarget(to, project);
			if (this.#link !== link || link.state !== "up" || this.#address !== from || !current ||
				!peer.devices.every(before => current.devices.some(now => now.id === before.id && now.key === before.key && now.encryption_key === before.encryption_key))) {
				throw new Error("not sent: the conversation or project access changed meanwhile");
			}
		}
		if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error(`not sent: ${refusedText(to, "too_large")}`);
		const sent_at = Date.now();
		if (!fitsFrame({ ...draft, body, from, sent_at })) throw new Error(`not sent: ${refusedText(to, "frame_too_large")}`);
		if (peer) this.#sharedWith(project);
		const sig = signStatement(store.deviceKey, ["message", store.settings.key, id, kind, from, to, project, body, reply_to ?? "", hops, sent_at]);
		const { promise, resolve } = Promise.withResolvers<Parameters<Sending["settle"]>[0]>();
		const envelope: SendEnvelope = { ...draft, body, from, sent_at, sig };
		const auto = this.#cause !== undefined;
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
		link.send({ t: "send", envelope, ...(auto ? { auto } : {}) });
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
		if (typeof result !== "object") return this.#tell(storedText(written, this.#nth(id)), id);
		this.#tell(notSentText(written, refusedText(written, result.code, result.retry_after_ms), this.#nth(id)), id);
		this.#finishReply(id);
		this.#written.delete(id);
		this.#close(id, false);
	}

	/** Which of the messages written to its address this one is, when others written there are not known to be read. */
	#nth(id: string): number | undefined {
		const own = this.#written.get(id);
		return own && [...this.#written.values()].filter(one => one.to === own.to).length > 1 ? own.nth : undefined;
	}

	/** After a reconnect: repeats what had no answer while that is still recent, and asks about everything else. */
	#resend(): void {
		this.#giveUp();
		for (const sending of this.#sending.values()) {
			const { envelope, auto } = sending;
			if (reachable(envelope.to, this.#store?.settings.member ?? "")) this.#link?.send({ t: "send", envelope, ...(auto ? { auto } : {}) });
			else if (!this.#activeMail().includes(envelope.project)) sending.settle({ code: "forbidden" });
			else sending.retry = true;
		}
		const replies = [...this.#replies].filter(([, to]) => !reachable(this.#real(to), this.#store?.settings.member ?? "")).map(([id]) => id);
		const ids = [...replies, ...this.#asked.keys()].filter(id => !this.#sending.has(id)).slice(-100);
		if (ids.length) this.#link?.send({ t: "query", ids });
	}

	#retryProjectMail(project: string): void {
		for (const sending of this.#sending.values()) {
			const { envelope, auto } = sending;
			if (!sending.retry || envelope.project !== project) continue;
			sending.retry = false;
			const target = this.#peerTarget(envelope.to, project);
			const recipients = peerRecipients(envelope.body);
			if (!target || !recipients?.every(id => target.devices.some(device => device.id === id))) sending.settle({ code: "forbidden" });
			else this.#link?.send({ t: "send", envelope, ...(auto ? { auto } : {}) });
		}
	}

	/** Ends the repeating of sends the relay never answered. What it did store, `query` and the answer still tell. */
	#giveUp(): void {
		for (const [id, { written, firstAt }] of this.#sending) {
			if (Date.now() - firstAt < RETRY_MS) continue;
			this.#sending.delete(id);
			// A project reply still needs a query: the relay may have stored it and timed out while we were away.
			if (reachable(this.#real(written), this.#store?.settings.member ?? "")) this.#replies.delete(id);
			this.#tell(neverAnsweredText(written, this.#nth(id)), id);
			this.#written.delete(id);
			this.notice(`omp-mesh: the relay never answered about the message to ${written}; it may not have been sent.`, "warning");
			if (this.#asked.has(id)) this.#standIns.expect(written, "none");
		}
	}

	/** A project reply can time out while the sender is away, even though it expects no further answer. */
	#finishReply(id: string): void {
		const to = this.#replies.get(id);
		if (!to) return;
		this.#replies.delete(id);
		if (!reachable(this.#real(to), this.#store?.settings.member ?? "")) this.#note({ answered: id });
	}

	#receipt(id: string, state: DeliveryState, reason?: Reason, why?: WaitWhy, timeout?: boolean): void {
		if (state === "recorded" || state === "answered") {
			// It was read: that it waits is not to be told any more.
			this.#retract(id);
			this.#finishReply(id);
			this.#written.delete(id);
			this.#saidToWait.delete(id);
			if (this.#held.get(id) === "there") this.#held.delete(id);
			if (state === "recorded" && this.#asked.has(id)) this.#read.add(id);
			return;
		}
		const to = this.#asked.get(id) ?? this.#replies.get(id);
		if (!to) return;
		const text = receiptText(to, state, reason, why, this.#nth(id), !reachable(this.#real(to), this.#store?.settings.member ?? ""), timeout);
		if (timeout && state === "expired") this.notice(`omp-mesh: ${to}: ${WAKE_TIMEOUT}`);
		const cause = `${reason} ${why}`;
		const said = state === "held" && this.#saidToWait.get(id) === cause;
		// Before the wait ends, so that the run reads why together with it.
		if (text && !said) this.#tell(text, id);
		if (state === "held") {
			if (!said) this.notice(`omp-mesh: ${text}`);
			this.#saidToWait.set(id, cause);
			if (this.#asked.has(id)) {
				this.#held.set(id, "there");
				this.#expect(to);
			} else if (this.#followUps.has(to) && !this.#open(to)) this.#standIns.expect(to, "later");
		} else if (text) {
			this.#finishReply(id);
			this.#written.delete(id);
			this.#saidToWait.delete(id);
			this.#close(id, false);
		}
	}

	/** Whether a message from this sender can be what comes back from `to`, as this conversation wrote it. */
	#reaches(to: string, { sender, project }: Pick<Envelope, "sender" | "project">): boolean {
		const real = this.#real(to);
		const parsed = parseAddress(real);
		return parsed?.kind === "person" ? parsed.member === sender.member && parsed.project === project : real === sender.address;
	}

	/**
	 * The open questions to an address this sender answers at, when it has read all asked there: what it writes may be its
	 * answer, though it is not marked as one.
	 */
	#readBy(message: Pick<Envelope, "sender" | "project">): [id: string, to: string][] {
		const open = [...this.#asked];
		return open.filter(([, to]) => this.#reaches(to, message) && open.every(([id, other]) => other !== to || this.#read.has(id)));
	}

	/** What may answer an own question is here and waits for the person: whoever waits for it must hear of that. */
	#heldHere(message: Pick<Envelope, "id" | "reply_to" | "sender" | "project">, limited: boolean): boolean {
		const { id, reply_to } = message;
		const marked = reply_to === undefined ? undefined : this.#asked.get(reply_to);
		const questions = reply_to !== undefined && marked !== undefined ? [[reply_to, marked]] : this.#readBy(message);
		if (questions.length === 0) return false;
		for (const [question] of questions) this.#held.set(question, "here");
		const [[question, to]] = questions;
		this.#tell(waitsHereText(message.sender.address, to, limited, this.#nth(question)), id);
		for (const [, other] of questions) this.#expect(other);
		return true;
	}

	/** `entered`: the answer is in the conversation; otherwise none is coming. */
	#close(id: string, entered: boolean): void {
		const to = this.#asked.get(id);
		if (!to) return;
		this.#asked.delete(id);
		this.#held.delete(id);
		this.#read.delete(id);
		this.#repliedTo.delete(id);
		this.#there.delete(id);
		this.#note({ answered: id });
		// An incoming message can close the question before its own delivery was confirmed.
		if (entered && this.#written.has(id) && !reachable(this.#real(to), this.#store?.settings.member ?? "")) {
			this.#replies.set(id, to);
			this.#note({ reply: id, to, by: this.#sessionId });
		}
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

	/** Only a new standalone wake. In particular, plan mode records idle IRC for the next prompt instead
	 * (omp 19.8.9 irc-bridge.ts:324-336). AgentSession's admission bracket starts before prompt setup,
	 * even while startup extensions are loading (agent-session.ts:4910-4924). */
	#peerIdle(): boolean {
		if (this.#inputs || performance.now() < this.#submittingUntil) return false;
		const session = mainSession();
		return !!session && isLocalAgentSession(session) && session.sessionManager.getSessionId() === this.#sessionId &&
			!session.isDisposed && !session.isSessionTransitioning && !session.hasPendingDeferredExtensions &&
			!session.isRunActive && !session.isBusyForSnapshot && !session.isAborting && !session.getPlanModeState()?.enabled &&
			!session.hasAdmittedSubmission && !session.queuedMessageCount && !session.ircWakesPending && !session.hasPendingWake;
	}

	/** Only the first request of the main run can admit a new project wake. A committed IRC record
	 * alone proves nothing: native prompt setup can write it ahead of the person's message. */
	context(event: ContextEvent, mainSessionId?: string) {
		if (this.#projectWake && mainSessionId === this.#sessionId) {
			const session = mainSession();
			if (session && isLocalAgentSession(session) && session.sessionManager.getSessionId() === mainSessionId && session.isRunActive) {
				const { id } = this.#projectWake;
				this.#projectWake = undefined;
				if (standaloneWake(event, session.messages, id) && this.#inbound?.project(id)) this.#withheld.delete(id);
			}
		}
		return projectMailContext(event, this.#withheld);
	}

	/** RPC and interactive input run *before* session.prompt (omp 19.8.9 rpc-mode.ts:2358,2496;
	 * input-controller.ts:1620,2010). An already accepted IRC wake owns the next turn. Let omp drain its
	 * idle delivery window before admitting the prompt, or it will fold both into the same request
	 * (agent-session.ts:2339-2347,2374-2379,9490-9509). Never wait on an already admitted submission:
	 * the window itself waits for those. A stuck wake must not lock out the person. */
	async input(prompt: boolean, check: () => Promise<void>): Promise<void> {
		const turn = this.#turn;
		const session = mainSession();
		this.#inputs++;
		try {
			if (this.#projectWake && session && isLocalAgentSession(session) && !session.hasAdmittedSubmission && session.hasQueuedIrcFrom(this.#projectWake.from)) {
				await within(session.waitForIdle(), 3_000);
			}
			await check();
		} finally {
			this.#inputs--;
			// Cover the gap from this hook through any later input handlers to agent_start. A handler may
			// consume a submission locally, in which case there will be no start to lift the reservation.
			if (prompt && turn === this.#turn && !session?.isStreaming) this.#submittingUntil = performance.now() + 30_000;
		}
	}

	#inboundHost(store: RelayStore, link: Link, turn: number): InboundHost {
		const mesh = this;
		const sessionManager = this.#ctx?.sessionManager;
		const { key, member } = store.settings;
		return {
			relayKey: key,
			member,
			sessionId: this.#sessionId,
			get maxRunsPerHour() {
				return store.maxRunsPerHour;
			},
			get sessionFile() {
				return sessionManager?.getSessionFile();
			},
			get address() {
				return mesh.#address;
			},
			trusts: publicKey => store.settings.trusted.includes(publicKey),
			deviceKey: device => this.#devices.find(one => one.id === device)?.key,
			peerKey: (other, project, device, address) => this.#activeMail().includes(project) ? this.#directory?.sender(project, other, device, address) : undefined,
			peerGithub: (other, project) => this.#peers.get(project)?.find(peer => peer.member === other)?.github,
			openPeerBody: async envelope => this.#sealedMail?.openFor(store.settings.device, envelope.body, envelope),
			reservePeerRun: (member, delivery, now) => {
				try {
					return (this.#peerBudget ??= new PeerWakeBudget(store.dir)).reserve(member, delivery, now);
				} catch {
					return false;
				}
			},
			send: frame => link.send(frame),
			asked: id => this.#asked.get(id),
			projects: () => this.#projects,
			able: () => turn === this.#turn && this.#ctx?.model !== undefined,
			idle: () => this.#runOver || !mainSession()?.isStreaming,
			peerIdle: () => this.#peerIdle(),
			entering: (envelope, how) => {
				if (envelope.sender.member !== member) this.#sharedWith(envelope.project);
				else this.#narrow([envelope.project]);
				if (how !== "prompt" && turn === this.#turn) {
					this.meter.message();
					this.#publishLocal();
				}
				// What came along with a prompt did not cause what follows; the person did.
				if (how !== "prompt") {
					// Several that wake one run count as the highest. Without a message, as for a background job, the old count stays.
					this.#cause = this.#causeOver && how !== "aside" ? envelope.hops : Math.max(this.#cause ?? 0, envelope.hops);
					if (how !== "aside") this.#causeOver = false;
				}
			},
			read: (envelope, late) => this.#owed.read(envelope, late),
			publishStatus: () => this.#publishStatus(),
			hand: async (envelope, body) => {
				const { address } = envelope.sender;
				this.#standIns.add(address);
				if (envelope.sender.member !== member) {
					// Put the exclusion before the IRC record in the session itself, so a crash, copy,
					// resume without a relay or expiry of the delivery journal cannot revive a fold.
					this.#withheld.add(envelope.id);
					this.#note({ projectWake: envelope.id });
					this.#projectWake = { id: envelope.id, from: address };
				}
				await mainSession()?.deliverIrcMessage({
					id: envelope.id,
					from: address,
					...(envelope.sender.member !== member ? { fromLabel: address } : {}),
					to: "Main",
					body,
					ts: envelope.sent_at,
					// Not omp's `replyTo`, which it words as "reply to": that it is one is never known.
					...(envelope.kind === "progress" ? { progress: true } : {}),
				});
			},
			entered: envelope => {
				if (envelope.sender.member !== member) this.#note({ projectWake: envelope.id, projected: true });
				this.#retract(envelope.id);
				// After the hand-over: a `wait` ends on the message, not on an agent that seems to have finished.
				if (envelope.kind !== "message") return;
				const marked = envelope.reply_to !== undefined && this.#asked.has(envelope.reply_to);
				// Unmarked, it may still be the answer; whether it is, the agent judges.
				const unmarked = marked ? [] : this.#readBy(envelope);
				if (envelope.reply_to) {
					this.#retract(envelope.reply_to);
					this.#close(envelope.reply_to, true);
				}
				for (const to of this.#followUps) {
					if (this.#real(to) !== envelope.sender.address) continue;
					this.#followUps.delete(to);
					if (!this.#open(to)) this.#standIns.answered(to);
				}
				// One message back closes the oldest question open at an address, so that a `wait` for the next goes on. It may
				// have answered them all, so the others do not stay open, nor come back on a resume, past this run. A `wait` for
				// one of those can then say that no reply came, though this message held it.
				const answered = new Set<string>();
				for (const [id, to] of unmarked) {
					if (!answered.has(to)) {
						answered.add(to);
						this.#close(id, true);
						continue;
					}
					if (this.#held.get(id) === "here") this.#held.delete(id);
					this.#repliedTo.add(id);
					this.#note({ answered: id });
				}
			},
			queued: from => {
				const session = mainSession();
				// While omp compacts it keeps messages elsewhere than in its queue.
				return session !== undefined && (session.hasQueuedIrcFrom(from) || session.ircWakesPending);
			},
			recorded: () => this.#recorded(),
			persist: async () => sessionManager?.ensureOnDisk(),
			heldHere: (message, wait) => this.#heldHere(message, wait === "limit"),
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
		this.meter.prompt();
		await this.#letIn();
		void this.#askOwners().catch(() => {});
	}

	/** `/mesh take`: the person lets in what waits, without a prompt. Resolves with how many messages went to omp. */
	take(): Promise<number> {
		return this.#letIn(ACCEPT_MS);
	}

	/** The person is here: the count of replies starts again, and what waits for them goes in. */
	async #letIn(waitMs?: number): Promise<number> {
		this.#cause = undefined;
		this.#causeOver = false;
		this.#typedAt = Date.now();
		this.#link?.reclaim();
		const taken = await this.#inbound?.prompted(waitMs);
		this.#showStatus();
		return taken ?? 0;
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
