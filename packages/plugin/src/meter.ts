/**
 * Turns what omp reports into numbers, never text. A model call is counted from exactly one of two places: the assistant
 * reply as it ends (`message_end`, in every agent and on every thread), or the `model_usage` entry omp journals for a
 * call that is no reply: compaction, titles and other background calls. `spikes/native-refs/usage.ts` shows
 * which call appears where.
 */
import { getBundledModels, getModelPricingStatus, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionContext, MessageEndEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { agentKind, toolKind } from "@omp-mesh/protocol";
import { type Delta, Tally } from "./numbers";

/** Where numbers of the moment go. */
export interface Target {
	/** The relay's folder. */
	dir: string;
	/** The one that counts in sums first. */
	projects: string[];
	/** A message started the run that is open. */
	caused: boolean;
}

/**
 * omp journals the usage of a reply it removes from the conversation a second time under this purpose
 * (`session/session-manager.ts:187`); `message_end` had it already.
 */
const DISCARDED_PURPOSE = "discarded-turn";
/** A machine that slept is not a run that was open meanwhile; the run is looked at every fifteen seconds. */
const MAX_STEP_MS = 60_000;

const bundled = new Map<string, ReadonlySet<string>>();

/** The name of a model in omp's own catalog; a provider or model a person configured may be named after a client. */
export function publicModel(provider: string, id: string): string {
	let ids = bundled.get(provider);
	if (!ids) {
		ids = new Set(isGeneratedProvider(provider) ? getBundledModels(provider).map(model => model.id) : []);
		bundled.set(provider, ids);
	}
	const name = `${provider}/${id}`;
	return ids.has(id) && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(name) ? name : "other";
}

interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
}

const count = (n: number): number => Math.max(0, Math.round(n || 0));

export class Meter {
	readonly #where: () => Target | undefined;
	readonly #failed: (error: unknown) => void;
	readonly tally = new Tally();
	/** `model_usage` entries looked at, by id and time, which a fork or a resume keeps. */
	readonly #entries = new Set<string>();
	/** Last entry list length & tail identity scanned, turning O(N²) session scans into O(1). */
	#scannedLen = 0;
	#scannedTail: string | undefined;
	/** Sessions of subagents, so that one revived is not one more. */
	readonly #subagents = new Set<string>();
	/** From a run's start until it ends with nothing to follow. */
	#open = false;
	#since: number | undefined;
	#ms = 0;
	#caused = false;
	#wakes = false;
	#joined = false;

	/** `failed`: a count that could not be written must never fail what was counted. */
	constructor(where: () => Target | undefined, failed: (error: unknown) => void) {
		this.#where = where;
		this.#failed = failed;
	}

	get caused(): boolean {
		return this.#caused;
	}

	/** A reply of a model has ended, in this agent. */
	reply(ctx: ExtensionContext, message: MessageEndEvent["message"]): void {
		if (message.role !== "assistant") return;
		const { usage, stopReason } = message;
		// A request the provider turned away was billed nothing and said nothing.
		if ((stopReason === "error" || stopReason === "aborted") && usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0) return;
		this.#safely(() => this.#call(ctx, message.provider, message.model, usage));
	}

	/** Counts the calls omp journaled in this agent's session since it was last looked at. */
	scan(ctx: ExtensionContext): void {
		this.#safely(() => {
			const entries = ctx.sessionManager.getEntries();
			const len = entries.length;
			const tail = len > 0 ? `${entries[len - 1].id}:${entries[len - 1].timestamp}` : undefined;
			if (len === this.#scannedLen && tail === this.#scannedTail) return;
			// Scan only appended entries when the prefix is intact; fall back to full scan after rewind/branch change.
			const prev = this.#scannedLen > 0 && this.#scannedLen <= len ? `${entries[this.#scannedLen - 1].id}:${entries[this.#scannedLen - 1].timestamp}` : undefined;
			const start = prev === this.#scannedTail ? this.#scannedLen : 0;
			for (let i = start; i < len; i++) {
				const entry = entries[i];
				if (entry.type !== "model_usage") continue;
				const key = `${entry.id} ${entry.timestamp}`;
				if (this.#entries.has(key)) continue;
				this.#entries.add(key);
				if (entry.purpose !== DISCARDED_PURPOSE) this.#call(ctx, entry.provider, entry.model, entry.usage);
			}
			this.#scannedLen = len;
			this.#scannedTail = tail;
		});
	}

	/** What a session holds as it opens was counted, or not, by whoever ran it then. */
	baseline(ctx: ExtensionContext): void {
		const entries = ctx.sessionManager.getEntries();
		for (const entry of entries) if (entry.type === "model_usage") this.#entries.add(`${entry.id} ${entry.timestamp}`);
		this.#scannedLen = entries.length;
		this.#scannedTail = entries.length > 0 ? `${entries[entries.length - 1].id}:${entries[entries.length - 1].timestamp}` : undefined;
	}

	#call(ctx: ExtensionContext, provider: string, id: string, usage: Usage): void {
		const to = this.#where();
		if (!to) return;
		const cost = usage.cost.total;
		let unpriced = 0;
		if (!(cost > 0)) {
			const model = ctx.modelRegistry.find(provider, id);
			const status = model && getModelPricingStatus(model);
			if (status !== "free" && status !== "included" && status !== "fixed") unpriced = 1;
		}
		this.tally.add(to.dir, to.projects, {
			call: {
				model: publicModel(provider, id),
				caused: to.caused,
				input: count(usage.input),
				output: count(usage.output),
				cache_read: count(usage.cacheRead),
				cache_write: count(usage.cacheWrite),
				cost_microusd: count(cost * 1e6),
				unpriced,
			},
		});
	}

	/** Counts once for each subagent, by the kind of its definition. */
	subagent(ctx: ExtensionContext): void {
		const session = ctx.sessionManager.getSessionId();
		if (this.#subagents.has(session)) return;
		this.#subagents.add(session);
		this.#count({ agent: agentKind(ctx.agent.name) });
	}

	tool(name: string): void {
		this.#count({ tool: toolKind(name) });
	}

	secret(): void {
		this.#count({ secrets: 1 });
	}

	/** A person's prompt, commands left out. The run that follows is theirs. */
	prompt(): void {
		this.#wakes = false;
		this.#count({ prompts: 1 });
	}

	/** A message enters the conversation by itself: it starts the next run, or joins the open one. */
	message(): void {
		if (!this.#open) this.#wakes = true;
		else if (!this.#caused && !this.#joined) {
			this.#joined = true;
			this.#count({ joined: 1 });
		}
	}

	runStarted(now = Date.now()): void {
		this.#since = now;
		if (this.#open) return;
		this.#open = true;
		this.#joined = false;
		this.#caused = this.#wakes;
		this.#wakes = false;
		if (this.#caused) this.#count({ started: 1 });
	}

	/** `willContinue`: omp goes on by itself, so the run is not over. */
	runEnded(willContinue: boolean, now = Date.now()): void {
		this.tick(now);
		this.#since = undefined;
		if (willContinue || !this.#open) return;
		const rest = Math.round(this.#ms / 1000);
		this.#count({ runs: 1, run_s: rest });
		this.#ms = 0;
		this.#open = false;
		this.#caused = false;
	}

	/** Adds up the time the run has been open, so that a killed omp has it up to the last look. */
	tick(now = Date.now()): void {
		if (this.#since === undefined) return;
		this.#ms += Math.min(now - this.#since, MAX_STEP_MS);
		this.#since = now;
		const seconds = Math.floor(this.#ms / 1000);
		if (seconds === 0) return;
		this.#ms -= seconds * 1000;
		this.#count({ run_s: seconds });
	}

	/** Another conversation: nothing of the last one's run belongs to it. */
	reset(): void {
		this.#since = undefined;
		this.#ms = 0;
		this.#scannedLen = 0;
		this.#scannedTail = undefined;
		this.#open = this.#caused = this.#wakes = this.#joined = false;
	}

	#count(delta: Delta): void {
		this.#safely(() => {
			const to = this.#where();
			if (to) this.tally.add(to.dir, to.projects, delta);
		});
	}

	#safely(work: () => void): void {
		try {
			work();
		} catch (error) {
			this.#failed(error);
		}
	}
}
