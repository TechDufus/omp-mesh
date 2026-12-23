import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { writePrivate } from "./sessions";

export interface LocalSession {
	pid: number;
	sessionId: string;
	relay: string | null;
	held: boolean;
	/** Set while this conversation's numbers are counted: what the threads that have no conversation of their own go by. */
	count?: { projects: string[]; caused: boolean };
}

let ownStart: string | undefined;

/** The same for the life of a process and different for a later one with its pid; undefined when there is no such process. */
export function processStart(pid: number): string | undefined {
	// Asked on every publish and count, and on macOS answered by running `ps`.
	if (pid === process.pid) return (ownStart ??= startOf(pid));
	return startOf(pid);
}

function startOf(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		if (process.platform === "linux") {
			const text = readFileSync(`/proc/${pid}/stat`, "utf8");
			// The process name, in parentheses, may itself hold spaces and parentheses.
			const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
			if (fields[0] === "Z" || fields[0] === "X") return undefined;
			// Ticks since boot, so the boot is part of the value.
			return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${fields[19]}`;
		}
		const result = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC" }, stderr: "ignore" });
		const [state, ...started] = result.stdout.toString().trim().split(/\s+/);
		return result.success && !state.startsWith("Z") && started.length > 0 ? started.join(" ") : undefined;
	} catch {
		return undefined;
	}
}

/** Which relay each local omp process belongs to, so that local messages stay within one. */
export class LocalSessions {
	readonly #dir: string;

	constructor(dir: string) {
		this.#dir = dir;
	}

	#fileOf(pid: number): string {
		return path.join(this.#dir, `${pid}.json`);
	}

	publish(own: Omit<LocalSession, "pid">): void {
		const { sessionId, relay, held, count } = own;
		writePrivate(this.#fileOf(process.pid), `${JSON.stringify({ sessionId, relay, held, count, start: processStart(process.pid) })}\n`);
	}

	withdraw(): void {
		try {
			unlinkSync(this.#fileOf(process.pid));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
	}

	get(pid: number): LocalSession | undefined {
		let data: unknown;
		try {
			data = JSON.parse(readFileSync(this.#fileOf(pid), "utf8"));
		} catch {
			return undefined;
		}
		if (typeof data !== "object" || data === null || !("sessionId" in data) || !("relay" in data) || !("held" in data) || !("start" in data)) return undefined;
		const { sessionId, relay, held, start } = data;
		if (typeof sessionId !== "string" || (relay !== null && typeof relay !== "string") || typeof held !== "boolean") return undefined;
		if (typeof start !== "string" || start !== processStart(pid)) return undefined;
		const count = "count" in data ? parseCount(data.count) : undefined;
		return { pid, sessionId, relay, held, ...(count ? { count } : {}) };
	}
}

function parseCount(value: unknown): LocalSession["count"] {
	if (typeof value !== "object" || value === null || !("projects" in value) || !("caused" in value)) return undefined;
	const { projects, caused } = value;
	if (!Array.isArray(projects) || !projects.every(one => typeof one === "string") || typeof caused !== "boolean") return undefined;
	return { projects, caused };
}

/** The local processes a call writes to as `agent://<pid>`; `unclear` when a target is put together at run time. */
export function localTargets(toolName: string, input: Record<string, unknown>): { pids: number[]; unclear: boolean } | undefined {
	const text = toolName === "write" ? input.path : toolName === "bash" ? input.command : toolName === "eval" ? input.code : undefined;
	if (typeof text !== "string") return undefined;
	const pids = new Set<number>();
	let unclear = false;
	const target = toolName === "write" ? /^\s*(?:\[)?agent:\/{1,2}([^/?#]*)/gi : /agent:\/\/([^\s/?#'"`;|&<>(),\]}]*)(.?)(?=([\w$]?))/gi;
	for (const match of text.matchAll(target)) {
		// A backslash before the quote or backtick that ends the name only escapes that.
		const host = /^['"`]/.test(match[2] ?? "") ? match[1].replace(/\\$/, "") : match[1];
		// Digits, a quote or backtick and more: a shell may make another number of them.
		if (/^\d+$/.test(host) && /^['"`]/.test(match[2] ?? "") && match[3]) unclear = true;
		else if (/^\d+$/.test(host)) pids.add(Number(host));
		// Nothing after the slashes, or something a shell or a program fills in.
		else if (host === "" ? toolName !== "write" && match[2] !== "" && /['"`$({+]/.test(match[2]) : /[$%{\\`*]/.test(host)) unclear = true;
	}
	return pids.size > 0 || unclear ? { pids: [...pids], unclear } : undefined;
}
