/**
 * What every side had seen when a wait ran out, as one timeline. A failure that comes once in many runs, on a machine
 * nobody can look at, has to explain itself.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { textOf } from "./fake-provider";
import type { Frame, Omp } from "./omp";

/** Something that happened, and to whom. */
export interface Seen {
	at: number;
	who: string;
	what: string;
}

/** The newest that a report shows. */
const MOST = 80;

/** On one line and not too long, without omp's reminders ahead of a prompt and the join codes that tests pass on. */
export const short = (text: unknown, max = 160): string =>
	String(text ?? "")
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
		.replace(/ompm1:[^@\s]*/g, "ompm1:…")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);

function told(frame: Frame): string | undefined {
	const content = (holder: unknown) => textOf((holder as { content?: unknown } | undefined)?.content);
	switch (frame.type) {
		case "agent_start":
			return "a run starts";
		case "agent_end":
			return "the run ends";
		case "irc_message":
			return `a message enters: ${short(content(frame.message))}`;
		case "tool_execution_start":
			return `calls ${frame.toolName} ${short(JSON.stringify(frame.args))}`;
		case "tool_execution_end":
			return `${frame.toolName} ${frame.isError ? "fails" : "answers"}: ${short(content(frame.result))}`;
		case "extension_ui_request":
			if (frame.method === "notify") return `tells its person: ${short(frame.message)}`;
			if (frame.method === "confirm") return `asks its person: ${short(frame.title)}`;
			if (frame.method === "setStatus" && frame.statusText) return `status line: ${short(frame.statusText)}`;
	}
	return undefined;
}

/** What omp itself warned of; `logs` is the folder it writes to. */
function warned(omp: Omp, who: string, logs: string): Seen[] {
	if (!existsSync(logs)) return [];
	const lines = readdirSync(logs)
		.filter(file => file.endsWith(`.${omp.pid}.log`))
		.flatMap(file => readFileSync(join(logs, file), "utf8").split("\n"));
	return lines.flatMap(line => {
		if (!/"level":"(warn|error)"/.test(line)) return [];
		try {
			const { timestamp, message } = JSON.parse(line);
			return [{ at: Date.parse(timestamp), who, what: `omp warns: ${short(message)}` }];
		} catch {
			// Still being written.
			return [];
		}
	});
}

export function seenBy(omp: Omp, who: string, logs: string): Seen[] {
	const asked = omp.requests.map(({ at, messages }) => ({ at, who, what: `its model is asked: ${short(textOf(messages.at(-1)?.content))}` }));
	const reported = omp.frames.flatMap((frame, i) => {
		const what = told(frame);
		return what === undefined ? [] : [{ at: omp.arrived[i], who, what }];
	});
	return [...asked, ...reported, ...warned(omp, who, logs)];
}

export const ago = (at: number, now: number): string => `${((now - at) / 1000).toFixed(1).padStart(6)} s ago`;

export function timeline(seen: readonly Seen[], now = Date.now()): string[] {
	const last = new Map<string, string>();
	return seen
		.toSorted((a, b) => a.at - b.at)
		// A test that polls `/mesh` gets the same answer over and over.
		.filter(({ who, what }) => last.get(who) !== what && last.set(who, what))
		.slice(-MOST)
		.map(({ at, who, what }) => `${ago(at, now)}  ${who}: ${what}`);
}
