/**
 * Teammates as agents of omp's own registry. Every way a model can write to `agent://bob@web-app` ends in
 * {@link StandIn.deliverIrcMessage}, so what must not leave is stopped there and nowhere else.
 */
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

/** omp's name for the person among those an agent can wait for. */
const PERSON = "@user";

/** Sends one message; rejects with the words the model should read. */
export type Deliver = (address: string, message: IrcMessage) => Promise<void>;

/** What a person who tries to run a teammate's conversation from omp's screens reads. */
class NotHere extends Error {
	constructor(address: string) {
		super(`${address} is a conversation on another machine. Ask your agent to write to it.`);
	}
}

/**
 * The session omp sees of a teammate. omp's screens read every registered agent (Tern's tray subscribes to each), so
 * this has all of the interface and no cast: a member omp adds must fail the type check, not the person's session.
 * There is no transcript: a later conversation must not find one.
 */
class StandIn implements AgentSessionHandle {
	/** Without one, or with this thread's, omp takes the object for a complete session of its own. */
	readonly instanceKey: string;
	readonly messages: never[] = [];
	readonly agent = { isPaused: false, state: { messages: this.messages, streamMessage: null, pendingToolCalls: new Set<string>() } };
	readonly sessionManager: AgentSessionHandle["sessionManager"];
	readonly hasPendingWake = false;
	readonly ircWakesPending = false;
	readonly sessionFile = undefined;
	readonly model = undefined;
	readonly thinkingLevel = undefined;
	readonly servingModel = undefined;
	readonly effectiveExtensionRoots: AgentSessionHandle["effectiveExtensionRoots"] = { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" };
	readonly hindsightActive = false;
	readonly #address: string;
	readonly #deliver: Deliver;
	readonly #listeners = new Set<(state: "running" | "idle") => void>();
	#asked = 0;
	#release: (() => void) | undefined;

	constructor(address: string, deliver: Deliver) {
		this.#address = address;
		this.#deliver = deliver;
		this.instanceKey = `mesh:${address}`;
		this.sessionManager = {
			getCwd: () => process.cwd(),
			getSessionId: () => this.instanceKey,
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
		};
	}

	/** True while an answer may come soon: this is what makes omp's `wait` wait. */
	get isStreaming(): boolean {
		return this.#asked > 0;
	}
	get runStartedAt(): number | undefined {
		return this.#asked > 0 ? this.#asked : undefined;
	}

	/** `soon`: someone is there to answer. `later`: it needs the person, which omp's `wait` tells the model. */
	set(answer: "soon" | "later" | "none"): void {
		this.#release?.();
		this.#release = answer === "later" ? AgentRegistry.global().awaits.hold(this.#address, [PERSON], { interruptible: false }) : undefined;
		this.#asked = answer === "soon" ? Date.now() : 0;
		for (const listener of this.#listeners) listener(answer === "soon" ? "running" : "idle");
	}

	async deliverIrcMessage(message: IrcMessage): Promise<"woken"> {
		await this.#deliver(this.#address, message);
		return "woken";
	}
	hasQueuedIrcFrom(): boolean {
		return false;
	}
	async waitForIrcReplies(): Promise<void> {}
	subscribeRunState(listener: (state: "running" | "idle") => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	hasIrcInterrupts(): boolean {
		return false;
	}
	emitIrcRelayObservation(): void {}
	/** No event of a teammate's run is known here. */
	subscribe(): () => void {
		return () => {};
	}
	getSessionStats(): ReturnType<AgentSessionHandle["getSessionStats"]> {
		return {
			sessionFile: undefined,
			sessionId: this.instanceKey,
			userMessages: 0,
			assistantMessages: 0,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 0,
			tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			premiumRequests: 0,
			cost: 0,
		};
	}
	getAdvisorStatusOverview(): ReturnType<AgentSessionHandle["getAdvisorStatusOverview"]> {
		return { configured: false, advisors: [] };
	}
	getSessionAgents(): never[] {
		return [];
	}
	async prompt(): Promise<never> {
		throw new NotHere(this.#address);
	}
	async steer(): Promise<never> {
		throw new NotHere(this.#address);
	}
	async applyAgentModelChange(): Promise<never> {
		throw new NotHere(this.#address);
	}
	async setWorkPoolYieldItems(): Promise<void> {}
	async reloadContext(): Promise<boolean> {
		return false;
	}
	async abort(): Promise<void> {}
	async dispose(): Promise<void> {}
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
		if (this.#peers.has(address)) return;
		const peer = new StandIn(address, this.#deliver);
		this.#peers.set(address, peer);
		AgentRegistry.global().register({
			id: address,
			displayName: address,
			kind: "sub",
			session: peer,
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

	expect(address: string, answer: "soon" | "later" | "none"): void {
		this.#peers.get(address)?.set(answer);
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
