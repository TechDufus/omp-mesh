/**
 * What happened to each message this machine took, one small file per message. After a crash any omp here can tell from it
 * whether the text was read; for 30 days it also tells a message that a relay sends a second time. A message answered
 * automatically is kept here with its answer until it is in its conversation, so that no restart loses it.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Envelope, isUuid, RETENTION_MS } from "@omp-mesh/protocol";
import { writePrivate } from "./config";
import { processStart } from "./local";

export interface JournalEntry {
	attempt: number;
	sessionId: string;
	sessionFile?: string;
	pid: number;
	/** When that process started: a pid alone may have been given to another one since. */
	started: string;
	/** Set before omp gets the text, so its absence proves that nobody read it. */
	handed: boolean;
	/** Settled for good. */
	done?: "recorded" | "answered" | "refused";
	/** Answered in a side turn and not yet in the conversation: what is still to enter it. */
	kept?: { envelope: Envelope; answer: string };
}

export class Journal {
	readonly #dir: string;

	constructor(relayDir: string) {
		this.#dir = join(relayDir, "journal");
		mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
	}

	get(id: string): JournalEntry | undefined {
		if (!isUuid(id)) return undefined;
		try {
			return JSON.parse(readFileSync(join(this.#dir, id), "utf8"));
		} catch {
			return undefined;
		}
	}

	set(id: string, entry: Omit<JournalEntry, "pid" | "started">): void {
		writePrivate(join(this.#dir, id), JSON.stringify({ ...entry, pid: process.pid, started: processStart(process.pid) ?? "" }));
	}

	delete(id: string): void {
		if (isUuid(id)) rmSync(join(this.#dir, id), { force: true });
	}

	/** What this conversation was to be given still, answered automatically before. */
	kept(sessionId: string): [string, JournalEntry][] {
		return readdirSync(this.#dir).flatMap(id => {
			const entry = this.get(id);
			return entry?.kept && !entry.done && entry.sessionId === sessionId ? [[id, entry]] : [];
		});
	}

	/**
	 * What can be said about a message whose connection was lost: `busy` when another running omp has it, otherwise
	 * whether the session it was given to holds it. This omp itself knows what it still has; what it does not know of
	 * belonged to a conversation it has left. One answered and still to enter its conversation is `side_answered`: the
	 * relay keeps it open and offers it to nobody else, so it is never answered twice.
	 */
	verdict(id: string): "busy" | "recorded" | "answered" | "refused" | "released" | "side_answered" {
		const entry = this.get(id);
		if (!entry) return "released";
		if (entry.done) return entry.done;
		if (entry.pid !== process.pid && processStart(entry.pid) === entry.started) return "busy";
		if (entry.handed && entry.sessionFile && fileHolds(entry.sessionFile, id)) return "recorded";
		return entry.kept ? "side_answered" : "released";
	}

	sweep(now = Date.now()): void {
		for (const name of readdirSync(this.#dir)) {
			const file = join(this.#dir, name);
			try {
				if (now - statSync(file).mtimeMs > RETENTION_MS) rmSync(file);
			} catch {
				// Another omp swept it first.
			}
		}
	}
}

/** Whether omp wrote a peer message with this id into a session file. */
export function fileHolds(sessionFile: string, id: string): boolean {
	try {
		return readFileSync(sessionFile, "utf8")
			.split("\n")
			.some(line => line.includes(id) && line.includes("irc:incoming"));
	} catch {
		return false;
	}
}
