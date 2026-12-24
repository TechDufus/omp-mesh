/**
 * Teammates as agents of omp's own registry. Every way a model can write to `agent://bob@web-app` ends in the stand-in
 * session's `deliverIrcMessage` on the main thread, so what must not leave is stopped there and nowhere else.
 */
import type { IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

/** omp's name for the person among those an agent can wait for. */
const PERSON = "@user";

/** Starts the `instanceKey` of every stand-in: no thread of omp's, so none takes one for a complete session of its own. */
const REMOTE = "mesh:";

/** Sends one message; rejects with the words the model should read. */
export type Deliver = (address: string, message: IrcMessage) => Promise<void>;

/**
 * Counts the question asked of `address` as answered in omp's `wait`, which would otherwise say that the teammate
 * finished its turn without replying. An installed omp serves extensions no `irc/*` module (importing one stops the
 * whole plugin from loading); the services of its agent hub carry the same bus.
 */
function settle(address: string): void {
	// Typed as the little the hub reads of it.
	const bus = createAgentHubRuntime().irc as IrcBusApi;
	bus.recordReply(address, MAIN_AGENT_ID);
}

/**
 * What is known of an answer to what was asked of a teammate. `soon`: someone is there to answer. `later`: it needs the
 * person, which omp's `wait` tells the model. `ended`: the teammate has the question and its run is over, so `wait` says
 * that it finished without replying. `none`: no answer is coming, and `wait` is not to speak of the question at all.
 */
type Answer = "soon" | "later" | "ended" | "none";

interface StandIn {
	readonly session: AgentSessionHandle;
	set(answer: Answer): void;
	/**
	 * No listener is told: an open `wait` looks again the moment one is, before it has seen the reply, and ends saying
	 * that none came. It ends on the reply itself instead.
	 */
	answered(): void;
}

/**
 * The session omp sees of a teammate, and how the plugin says whether an answer is coming. omp's screens read every
 * registered agent (Tern's tray subscribes to each), so the session has all of the interface and no cast: a member omp
 * adds must fail the type check, not the person's session. There is no transcript: a later conversation must not find one.
 *
 * The session is a plain object on purpose. Subagents on worker threads read the registry through a bridge that refuses
 * any instance of a class it does not know, which made them fail at their start; of a plain object it sends the values,
 * and the functions as calls back to this thread.
 */
function standIn(address: string, deliver: Deliver): StandIn {
	const instanceKey = `${REMOTE}${address}`;
	const messages: never[] = [];
	const listeners = new Set<(state: "running" | "idle") => void>();
	let asked = 0;
	let release: (() => void) | undefined;
	/** What a person who tries to run a teammate's conversation from omp's screens reads. */
	const notHere = async (): Promise<never> => {
		throw new Error(`${address} is a conversation on another machine. Ask your agent to write to it.`);
	};
	const session: AgentSessionHandle = {
		instanceKey,
		messages,
		agent: { isPaused: false, state: { messages, streamMessage: null, pendingToolCalls: new Set<string>() } },
		sessionManager: {
			getCwd: () => process.cwd(),
			getSessionId: () => instanceKey,
			getSessionFile: () => undefined,
			getArtifactsDir: () => null,
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				orchestrationCacheRead: 0,
				premiumRequests: 0,
				cost: 0,
				subagentCost: 0,
				aiuNano: 0,
				aiuUnknownCalls: 0,
			}),
			getForkBaseline: () => undefined,
		},
		/** True while an answer may come soon: this is what makes omp's `wait` wait. */
		get isStreaming() {
			return asked > 0;
		},
		get runStartedAt() {
			return asked > 0 ? asked : undefined;
		},
		hasPendingWake: false,
		ircWakesPending: false,
		sessionFile: undefined,
		model: undefined,
		thinkingLevel: undefined,
		servingModel: undefined,
		effectiveExtensionRoots: { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" },
		hindsightActive: false,
		deliverIrcMessage: async message => {
			await deliver(address, message);
			return "woken";
		},
		hasQueuedIrcFrom: () => false,
		waitForIrcReplies: async () => {},
		subscribeRunState: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		hasIrcInterrupts: () => false,
		emitIrcRelayObservation: () => {},
		/** No event of a teammate's run is known here. */
		subscribe: () => () => {},
		getSessionStats: () => ({
			sessionFile: undefined,
			sessionId: instanceKey,
			userMessages: 0,
			assistantMessages: 0,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 0,
			tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			premiumRequests: 0,
			cost: 0,
		}),
		getAdvisorStatusOverview: () => ({ configured: false, advisors: [] }),
		getSessionAgents: () => [],
		prompt: notHere,
		steer: notHere,
		applyAgentModelChange: notHere,
		setWorkPoolYieldItems: async () => {},
		reloadContext: async () => false,
		abort: async () => {},
		dispose: async () => {},
	};
	return {
		session,
		set(answer) {
			// An open `wait` looks again whenever a block is taken or released, and takes a teammate that neither runs nor
			// is blocked for one that finished without replying: the new state is in place before the old one goes.
			const previous = release;
			asked = answer === "soon" ? Date.now() : 0;
			release = answer === "later" ? AgentRegistry.global().awaits.hold(address, [PERSON], { interruptible: false }) : undefined;
			previous?.();
			for (const listener of listeners) listener(answer === "soon" ? "running" : "idle");
		},
		answered() {
			release?.();
			release = undefined;
			asked = 0;
		},
	};
}

/**
 * Whether omp's registry holds a teammate under this address, asked from any thread: a worker thread has its own copy
 * of this plugin, which made none of the stand-ins it sees there.
 */
export function isTeammate(address: string): boolean {
	return AgentRegistry.global().get(address)?.session?.instanceKey.startsWith(REMOTE) ?? false;
}

export class StandIns {
	readonly #deliver: Deliver;
	readonly #peers = new Map<string, StandIn>();

	constructor(deliver: Deliver) {
		this.#deliver = deliver;
	}

	has(address: string): boolean {
		return this.#peers.has(address);
	}

	add(address: string): void {
		const registry = AgentRegistry.global();
		let peer = this.#peers.get(address);
		// omp's hub can kill any agent it lists, which would leave the address dead until the teammate came back.
		if (peer && registry.get(address)?.session === peer.session) return;
		peer ??= standIn(address, this.#deliver);
		this.#peers.set(address, peer);
		registry.register({
			id: address,
			displayName: address,
			// What omp calls a session that no other spawned. A `sub` gets a card in Tern's tray, finished and counting up
			// for ever, which fails to open and whose Kill takes the address away.
			kind: "main",
			session: peer.session,
			// With a file, other omp processes here could write to the teammate around this plugin.
			sessionFile: null,
			// Parked agents get direct messages and no broadcasts.
			status: "parked",
		});
	}

	/** Keeps exactly these, so that who left is gone and an open question to a remaining one stays. */
	keep(addresses: ReadonlySet<string>): void {
		for (const address of this.#peers.keys()) if (!addresses.has(address)) this.#remove(address);
		for (const address of addresses) this.add(address);
	}

	/** What to tell omp of an answer to the questions asked of `address`. */
	expect(address: string, answer: Answer): void {
		if (answer === "none") settle(address);
		this.#peers.get(address)?.set(answer);
	}

	/**
	 * The reply has been handed to the conversation. It may come from another address than the one asked (a
	 * conversation's for a person's), which omp would not count as the answer.
	 */
	answered(address: string): void {
		settle(address);
		this.#peers.get(address)?.answered();
	}

	clear(): void {
		for (const address of this.#peers.keys()) this.#remove(address);
	}

	#remove(address: string): void {
		this.#peers.get(address)?.set("none");
		this.#peers.delete(address);
		AgentRegistry.global().unregister(address);
	}
}

/** The conversation's own session, which takes messages the way omp's local agents get them. */
export function mainSession() {
	return AgentRegistry.global().get(MAIN_AGENT_ID)?.session ?? undefined;
}
