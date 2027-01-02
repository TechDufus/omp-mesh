import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { writePrivate } from "./sessions";
import { inSpans, inertTextSpans, type Span } from "./shell-text";

export interface LocalSession {
	pid: number;
	sessionId: string;
	relay: string | null;
	/** Read only by versions before 0.3.0; later ones go by the session's record. */
	held: boolean;
	/** Set while this conversation's numbers are counted: what the threads that have no conversation of their own go by. */
	count?: { projects: string[]; caused: boolean };
}

let ownStart: string | undefined;
let bootId: string | undefined;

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
			// Ticks since boot, so the boot is part of the value; boot_id is constant until reboot.
			bootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			return `${bootId}:${fields[19]}`;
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

/** Quotes and backticks that close or open right after a name, with the backslashes that escape them. */
const QUOTES = /^(?:\\*["'`])*/;
/** What a shell or a program joins to a name, right behind the quotes that follow it; `.` as Perl writes it. */
const JOINED = /^(?:[\w$%{*+]|\\[\d$\n]|\s*(?:\+|\.(?:format|concat)\b)|\.[ \t]*\$|[ \t]+\.[ \t]+[$"'(A-Za-z_])/;
/** A command that puts what comes after the scheme onto it: `printf` its arguments, awk the strings written beside each other. */
const GATHERS = /\bprintf\b[^\n;&|]*$|\b[gmn]?awk\b(?:[^']*'[^']*')*[^']*'[^']*"$/;
/** Another word of the same command, which a redirection or a comment is not. */
const NEXT = /^[ \t]+(?!\d*[<>])[^\s;&|<>)}\]#]/;
/** What a name starts with when something fills in a number: `$PID`, `{pid}`, `%d`, `1\2`, `12*`; not `\d` or `(\d+)` of a pattern. */
const FILLED_IN = /^\d*(?:[$%{*]|\\+(?:[\d$`{\n"']|$))/;
/** What stands before a name that is kept in a variable, or joined with others. */
const KEPT = /(?:(?:^|[\s;&|(])[A-Za-z_]\w*[ \t]*\+?=|(?:join|concat)\s*\(\s*[[(]?)[ \t]*[rbuf]*\\*["']?$/i;

/**
 * The local processes a call writes to as `agent://<pid>`; `unclear` when a target is put together at run time. A command or a
 * program that only mentions the scheme, as a search pattern or prose does, names no target.
 */
export function localTargets(toolName: string, input: Record<string, unknown>): { pids: number[]; unclear: boolean } | undefined {
	const text = toolName === "write" ? input.path : toolName === "bash" ? input.command : toolName === "eval" ? input.code : undefined;
	if (typeof text !== "string") return undefined;
	const pids = new Set<number>();
	let unclear = false;
	if (toolName === "write") {
		const host = /^\s*(?:\[)?agent:\/{1,2}([^/?#]*)/i.exec(text)?.[1];
		if (host === undefined) return undefined;
		if (/^\d+$/.test(host)) pids.add(Number(host));
		else unclear = /[$%{\\`*]/.test(host);
	} else {
		let inert: Span[] | undefined;
		for (const match of text.matchAll(/agent:\/\/([^\s/?#'"`;|&<>(),\]}]*)/gi)) {
			if (toolName === "bash") {
				inert ??= inertTextSpans(text);
				if (inSpans(inert, match.index)) continue;
			}
			const rest = text.slice(match.index + match[0].length);
			const quotes = QUOTES.exec(rest)?.[0] ?? "";
			const after = rest.slice(quotes.length);
			const joined = quotes !== "" && JOINED.test(after);
			// A backslash before a quote or backtick only escapes that.
			const host = quotes === "" ? match[1] : match[1].replace(/\\+$/, "");
			const before = text.slice(Math.max(0, match.index - 80), match.index);
			if (/^\d+$/.test(host)) {
				// A backtick that no other one opened starts a command whose output the shell joins to the number.
				if (joined || (quotes.endsWith("`") && !before.endsWith("`"))) unclear = true;
				else pids.add(Number(host));
			} else if (host === "") {
				if (joined || KEPT.test(before) || (quotes !== "" && NEXT.test(after) && GATHERS.test(text.slice(0, match.index)))) unclear = true;
				// A shell matches `[…]` against what there is, but not inside quotes.
			} else if (FILLED_IN.test(host) || (/^\d*\[/.test(host) && !/["']$/.test(before))) unclear = true;
		}
	}
	return pids.size > 0 || unclear ? { pids: [...pids], unclear } : undefined;
}
