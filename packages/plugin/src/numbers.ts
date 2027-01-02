/**
 * What this machine counted for one relay and has not had confirmed, one folder of small files beside the journal. Each
 * writer, one per process and worker thread, numbers its own batches. The one being added up is rewritten whole on every
 * change, so a killed omp keeps it, and is frozen under its number before it is sent, so that it is repeated unchanged.
 * Whoever sends the lowest number left of each writer may be any omp here: the relay counts a number once.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "@oh-my-pi/pi-utils";
import { type AgentKind, type ClientFrame, type ErrorCode, type ToolKind, type UsageBatch, type UsageMode, USAGE_MAX_AGE_S } from "@omp-mesh/protocol";
import { version } from "../package.json";
import { processStart } from "./local";

/** How long numbers are added up before they are sent, within a run. */
export const BATCH_MS = 15_000;
const HOUR_MS = 3_600_000;
/** A batch its writer has not touched across two clock hours is left to whoever sends. */
const STALE_MS = 2 * HOUR_MS;
const RESEND_MS = 60_000;
/** As many as one `usage` frame carries. */
const MAX_MODELS = 96;

const SYSTEM = process.platform === "linux" || process.platform === "darwin" ? process.platform : process.platform === "win32" ? "windows" : "other";

type Batch = Omit<UsageBatch, "t" | "age_s">;

/** A batch in its file, with whose it is while it is added up. */
interface Stored {
	pid: number;
	started: string;
	/** When the first thing in it was counted. */
	first: number;
	batch: Batch;
}

/** One reply of a model. */
export type Call = Omit<Batch["models"][number], "calls">;

/** One thing to count. */
export interface Delta {
	prompts?: number;
	runs?: number;
	run_s?: number;
	started?: number;
	joined?: number;
	secrets?: number;
	tool?: ToolKind;
	agent?: AgentKind;
	call?: Call;
}

const SUMS = ["prompts", "runs", "run_s", "started", "joined", "secrets"] as const;

/** What one writer counted on one local day, for `/mesh`. */
export interface Totals {
	day: string;
	prompts: number;
	runs: number;
	calls: number;
	input: number;
	output: number;
	cached: number;
	cost_microusd: number;
	unpriced: number;
}

const TOTALS = ["prompts", "runs", "calls", "input", "output", "cached", "cost_microusd", "unpriced"] as const;

const dayOf = (now: number): string => new Date(now).toLocaleDateString("sv");
const noTotals = (day: string): Totals => ({ day, prompts: 0, runs: 0, calls: 0, input: 0, output: 0, cached: 0, cost_microusd: 0, unpriced: 0 });
const folder = (relayDir: string): string => join(relayDir, "numbers");
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

/** Whole or not at all for whoever reads it. Not forced to disk: what is at stake is a killed process, not a power cut. */
function write(file: string, value: unknown): void {
	writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
}

/** Undefined for a file that is gone or cannot be read. */
function read<T>(file: string): T | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export class Tally {
	readonly #instance = crypto.randomUUID();
	#seq = 1;
	#open: { dir: string; stored: Stored } | undefined;
	#openDirty = false;
	#openWrittenAt = 0;
	#today: { dir: string; totals: Totals } | undefined;
	#started: string | undefined;

	/** `projects`: those of the conversation, the one that counts in sums first. A batch is for one such set and one hour. */
	add(relayDir: string, projects: string[], delta: Delta, now = Date.now()): void {
		const dir = folder(relayDir);
		const open = this.#open;
		if (open) {
			const { first, batch } = open.stored;
			const full = delta.call !== undefined && batch.models.length >= MAX_MODELS;
			if (open.dir !== dir || full || Math.floor(first / HOUR_MS) !== Math.floor(now / HOUR_MS) || batch.projects.join() !== projects.join()) this.freeze();
		}
		const created = !this.#open;
		if (created) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			this.#started ??= processStart(process.pid) ?? "";
			const batch: Batch = {
				instance: this.#instance,
				seq: this.#seq,
				projects: [...projects],
				omp: VERSION,
				plugin: version,
				system: SYSTEM,
				prompts: 0,
				runs: 0,
				run_s: 0,
				started: 0,
				joined: 0,
				secrets: 0,
				// Nothing is refused any more (D52), but relays require the field.
				gated: 0,
				tools: [],
				agents: [],
				models: [],
			};
			this.#open = { dir, stored: { pid: process.pid, started: this.#started, first: now, batch } };
		}
		const { batch } = this.#open!.stored;
		for (const sum of SUMS) batch[sum] += delta[sum] ?? 0;
		if (delta.tool) {
			const found = batch.tools.find(one => one.kind === delta.tool);
			if (found) found.n++;
			else batch.tools.push({ kind: delta.tool, n: 1 });
		}
		if (delta.agent) {
			const found = batch.agents.find(one => one.kind === delta.agent);
			if (found) found.n++;
			else batch.agents.push({ kind: delta.agent, n: 1 });
		}
		const { call } = delta;
		if (call) {
			const found = batch.models.find(one => one.model === call.model && one.caused === call.caused);
			if (found) {
				found.calls++;
				found.input += call.input;
				found.output += call.output;
				found.cache_read += call.cache_read;
				found.cache_write += call.cache_write;
				found.cost_microusd += call.cost_microusd;
				found.unpriced += call.unpriced;
			} else batch.models.push({ ...call, calls: 1 });
		}
		// Write immediately on batch creation, prompts/runs/model calls, or at least once per second during tool bursts.
		const important = created || delta.prompts !== undefined || delta.runs !== undefined || call !== undefined;
		if (important || now - this.#openWrittenAt >= 1000) {
			write(join(dir, `${this.#instance}.open`), this.#open!.stored);
			this.#openDirty = false;
			this.#openWrittenAt = now;
		} else {
			this.#openDirty = true;
		}
		if (!delta.prompts && !delta.runs && !call) return;
		const day = dayOf(now);
		if (this.#today?.dir !== dir || this.#today.totals.day !== day) this.#today = { dir, totals: noTotals(day) };
		const { totals } = this.#today;
		totals.prompts += delta.prompts ?? 0;
		totals.runs += delta.runs ?? 0;
		if (call) {
			totals.calls++;
			totals.input += call.input;
			totals.output += call.output;
			totals.cached += call.cache_read;
			totals.cost_microusd += call.cost_microusd;
			totals.unpriced += call.unpriced;
		}
		write(join(dir, `${this.#instance}.day`), totals);
	}

	/** Closes the batch being added up, if it has been so for `olderThan` milliseconds, so that it can be sent. */
	freeze(olderThan = 0, now = Date.now()): void {
		const open = this.#open;
		// Without an age to wait for, also one that the clock, set back meanwhile, puts in the future.
		if (!open || (olderThan > 0 && now - open.stored.first < olderThan)) {
			if (open && this.#openDirty) {
				write(join(open.dir, `${this.#instance}.open`), open.stored);
				this.#openDirty = false;
				this.#openWrittenAt = now;
			}
			return;
		}
		if (this.#openDirty) {
			write(join(open.dir, `${this.#instance}.open`), open.stored);
			this.#openDirty = false;
		}
		this.#open = undefined;
		const seq = this.#seq++;
		try {
			renameSync(join(open.dir, `${this.#instance}.open`), join(open.dir, `${this.#instance}.${seq}.json`));
		} catch (error) {
			// Frozen by another omp that found it left alone, or the relay was left.
			if (!missing(error)) throw error;
		}
	}
}

/** What every omp of this machine counted today for one relay. */
export function today(relayDir: string, now = Date.now()): Totals {
	const dir = folder(relayDir);
	const sum = noTotals(dayOf(now));
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return sum;
	}
	for (const name of names) {
		if (!name.endsWith(".day")) continue;
		const totals = read<Totals>(join(dir, name));
		if (totals?.day === sum.day) for (const key of TOTALS) sum[key] += totals[key];
	}
	return sum;
}

/** The one notice a person gets from each relay, before anything is counted. */
export function numbersNotice(label: string, mode: UsageMode): string {
	const who = mode === "people" ? "They are kept for each person: you see yours, and its admins see them." : "They are kept only as sums of groups, not per person.";
	return `omp-mesh: ${label} records numbers about your work in its projects: when you were active, prompts, runs and their time, model calls with tokens and estimated cost by model, tool calls and subagents by kind, messages, what was held or refused, omp and plugin version and system. Never text: no prompts, messages, file names, commands, branches or titles. ${who} /mesh shows today's.`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What `/mesh` says of the numbers. */
export function numbersLine(mode: UsageMode, totals: Totals, held: boolean): string {
	const { prompts, runs, calls, input, output, cached, cost_microusd, unpriced } = totals;
	const price = `about $${(cost_microusd / 1e6).toFixed(2)}${unpriced ? `, ${plural(unpriced, "call")} without a price` : ""}`;
	const kept = mode === "people" ? "kept per person" : "kept only as sums of groups";
	return `Numbers are recorded here (${kept}, never text)${held ? ", none while this conversation is held" : ""}. Today from this machine: ${plural(prompts, "prompt")}, ${plural(runs, "run")}, ${plural(calls, "model call")}, ${compact.format(input)} tokens in and ${compact.format(cached)} cached, ${compact.format(output)} out, ${price}.`;
}

const FROZEN = /^([0-9a-f-]{36})\.(\d+)\.json$/;

/** Sends what is frozen, one batch of each writer at a time, and removes what the relay confirmed. */
export class Courier {
	readonly #dir: string;
	readonly #send: (frame: ClientFrame) => boolean;
	readonly #out = new Map<string, { seq: number; at: number }>();
	/** The relay keeps what this machine sends only once another of the person's machines has vouched for it. */
	#unwanted = false;

	constructor(relayDir: string, send: (frame: ClientFrame) => boolean) {
		this.#dir = folder(relayDir);
		this.#send = send;
	}

	/** A new connection, or a lost one: what was sent over the old one may not have arrived. */
	reset(): void {
		this.#out.clear();
		this.#unwanted = false;
	}

	flush(now = Date.now()): void {
		if (this.#unwanted) return;
		let names: string[];
		try {
			names = readdirSync(this.#dir);
		} catch {
			return;
		}
		const next = new Map<string, number>();
		const found = (instance: string, seq: number) => next.set(instance, Math.min(seq, next.get(instance) ?? seq));
		for (const name of names) {
			const frozen = FROZEN.exec(name);
			if (frozen) found(frozen[1], Number(frozen[2]));
			else if (name.endsWith(".open")) {
				const stored = this.#abandoned(name, now);
				if (stored) found(stored.batch.instance, stored.batch.seq);
			} else if (name.endsWith(".day") || name.endsWith(".tmp")) this.#sweep(name, now);
		}
		for (const [instance, seq] of next) {
			const out = this.#out.get(instance);
			if (out && now - out.at < RESEND_MS) continue;
			const file = join(this.#dir, `${instance}.${seq}.json`);
			const stored = read<Stored>(file);
			const age_s = stored ? Math.max(0, Math.floor((now - stored.first) / 1000)) : Number.NaN;
			if (!stored || !(age_s <= USAGE_MAX_AGE_S)) {
				rmSync(file, { force: true });
				continue;
			}
			if (!this.#send({ t: "usage", ...stored.batch, instance, seq, age_s })) return;
			this.#out.set(instance, { seq, at: now });
		}
	}

	/** The batch of a process that is gone, or one left alone for hours, frozen now; undefined while its writer has it. */
	#abandoned(name: string, now: number): Stored | undefined {
		const file = join(this.#dir, name);
		const stored = read<Stored>(file);
		if (!stored || (now - stored.first < STALE_MS && (stored.pid === process.pid || processStart(stored.pid) === stored.started))) return undefined;
		try {
			renameSync(file, join(this.#dir, `${stored.batch.instance}.${stored.batch.seq}.json`));
		} catch (error) {
			if (!missing(error)) throw error;
		}
		return stored;
	}

	#sweep(name: string, now: number): void {
		const file = join(this.#dir, name);
		try {
			if (now - statSync(file).mtimeMs > 48 * HOUR_MS) rmSync(file);
		} catch {
			// Another omp swept it first.
		}
	}

	confirmed(instance: string, seq: number): void {
		rmSync(join(this.#dir, `${instance}.${seq}.json`), { force: true });
		if (this.#out.get(instance)?.seq === seq) this.#out.delete(instance);
		this.flush();
	}

	/** An `error` whose `id` may name a writer of ours. */
	refused(instance: string, code: ErrorCode): void {
		const out = this.#out.get(instance);
		if (!out) return;
		if (code === "unvouched") this.#unwanted = true;
		// Another machine's writer: this one must never send it.
		if (code !== "forbidden") return;
		rmSync(join(this.#dir, `${instance}.${out.seq}.json`), { force: true });
		this.#out.delete(instance);
	}
}
