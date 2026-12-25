import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** What a conversation read of somebody else's: a repository, a conversation of another relay, or what cannot be told. */
export interface HoldReason {
	kind: "repository" | "transcript" | "unknown";
	what: string;
}

export interface SessionRecord {
	relay: string | null;
	/**
	 * `theirs` is missing in a mark of a version before 0.3.0. Those marked a conversation for its person's own repositories
	 * and files too, under kinds that are read as `unknown` here.
	 */
	held?: HoldReason & { theirs?: true };
	/** Of a conversation on no relay: the repositories it was opened in, and the folder of one that cannot be told. */
	repos?: string[];
}

const KINDS: Record<string, HoldReason["kind"]> = { repository: "repository", transcript: "transcript", unknown: "unknown", push: "unknown", url: "unknown", memory: "unknown", file: "unknown" };

/** Atomic and readable by the owner only, so a concurrent reader sees the old file or the new one. */
export function writePrivate(file: string, text: string): void {
	const dir = path.dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		renameSync(temporary, file);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {}
		throw error;
	}
}

function parseHold(value: unknown): SessionRecord["held"] {
	if (typeof value !== "object" || value === null || !("kind" in value) || !("what" in value)) return undefined;
	const { kind, what } = value;
	if (typeof kind !== "string" || typeof what !== "string" || !Object.hasOwn(KINDS, kind)) return undefined;
	return { kind: KINDS[kind], what, ...("theirs" in value && value.theirs === true ? { theirs: true } : {}) };
}

/** A record as a file or a conversation's own notes hold it. */
export function parseRecord(value: unknown): SessionRecord | undefined {
	if (typeof value !== "object" || value === null || !("relay" in value)) return undefined;
	const { relay } = value;
	if (relay !== null && typeof relay !== "string") return undefined;
	const record: SessionRecord = { relay };
	if ("held" in value) {
		record.held = parseHold(value.held);
		if (!record.held) return undefined;
	}
	if ("repos" in value) {
		const { repos } = value;
		if (!Array.isArray(repos) || !repos.every(repo => typeof repo === "string")) return undefined;
		record.repos = repos;
	}
	return record;
}

const damaged = (file: string): SessionRecord => ({ relay: null, held: { kind: "unknown", what: `unreadable mesh record ${file}; delete it or start a new conversation with /new`, theirs: true } });

/**
 * One index for all relays, by omp session id. One file per session, in `<file>.d/`, so that several omp processes never rewrite each
 * other's records and there is no lock to go stale.
 */
export class Sessions {
	readonly #dir: string;
	readonly #now: () => number;

	constructor(file: string, now: () => number = Date.now) {
		this.#dir = `${file}.d`;
		this.#now = now;
	}

	#fileOf(id: string): string {
		const name = encodeURIComponent(id);
		return path.join(this.#dir, `${name.length <= 200 ? name : new Bun.CryptoHasher("sha256").update(id).digest("hex")}.json`);
	}

	get(id: string): SessionRecord | undefined {
		const file = this.#fileOf(id);
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			return error instanceof Error && "code" in error && error.code === "ENOENT" ? undefined : damaged(file);
		}
		try {
			return parseRecord(JSON.parse(text)) ?? damaged(file);
		} catch {
			return damaged(file);
		}
	}

	/** Drops a record, so that a conversation nobody has used yet can be decided again. */
	forget(id: string): void {
		rmSync(this.#fileOf(id), { force: true });
	}

	set(id: string, record: SessionRecord): void {
		writePrivate(this.#fileOf(id), `${JSON.stringify({ ...record, updated: this.#now() })}\n`);
	}
}
