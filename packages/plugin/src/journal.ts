/**
 * What happened to each message this machine took, one small file per message. After a crash any omp here can tell from it
 * whether the text was read; for 30 days it also tells a message that a relay sends a second time.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Envelope, isUuid, RETENTION_MS } from "@omp-mesh/protocol";
import { writePrivate } from "./config";
import { processStart } from "./local";

/** What tells a message that waits here, or is read, apart from others: who wrote it, to what, and when. */
export type Origin = Pick<Envelope, "kind" | "sender" | "sent_at" | "reply_to">;

export interface JournalEntry {
	attempt: number;
	sessionId: string;
	sessionFile?: string;
	pid: number;
	/** When that process started: a pid alone may have been given to another one since. */
	started: string;
	/** Set before omp gets the text, so its absence proves that nobody read it. */
	handed: boolean;
	/** A progress note given back to the relay: whichever omp here reads its answer can tell that it is past. */
	left?: Origin;
	/** Settled for good. */
	done?: "recorded" | "answered" | "refused";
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

	/**
	 * What can be said about a message whose connection was lost: `busy` when another running omp has it, otherwise
	 * whether the session it was given to holds it. This omp itself knows what it still has; what it does not know of
	 * belonged to a conversation it has left.
	 */
	verdict(id: string): "busy" | "recorded" | "answered" | "refused" | "released" {
		const entry = this.get(id);
		if (entry?.done) return entry.done;
		if (!entry || entry.left) return "released";
		if (entry.pid !== process.pid && processStart(entry.pid) === entry.started) return "busy";
		if (entry.handed && entry.sessionFile && fileHolds(entry.sessionFile, id)) return "recorded";
		return "released";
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
