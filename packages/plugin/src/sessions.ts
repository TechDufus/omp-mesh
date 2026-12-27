import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isName, isUuid } from "@omp-mesh/protocol";

/** What a conversation read of somebody else's: a repository, a conversation of another relay, or what cannot be told. */
export interface HoldReason {
	kind: "repository" | "transcript" | "unknown";
	what: string;
}

export interface SessionRecord {
	relay: string | null;
	held?: HoldReason;
	/** Projects common to the repositories this conversation has read since it started. Never grows. */
	peerProjects?: string[];
	/** Once another person's text is exchanged, it must not travel into a different project. */
	peerProject?: string;
	/** The original enrollment. Rejoining under a different identity cannot reuse an old conversation's context. */
	peerDevice?: string;
	/**
	 * Of a conversation on no relay: every repository it worked in, and the folder of one that cannot be told. Missing when
	 * that is not known, as for one from before 0.3.0.
	 */
	repos?: string[];
}

/** Versions before 0.3.0 told more of them apart, and held a conversation for its person's own files too. */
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

function parseHold(value: unknown): HoldReason | undefined {
	if (typeof value !== "object" || value === null || !("kind" in value) || !("what" in value)) return undefined;
	const { kind, what } = value;
	if (typeof kind !== "string" || typeof what !== "string" || !Object.hasOwn(KINDS, kind)) return undefined;
	return { kind: KINDS[kind], what };
}

function parseRecord(value: unknown): SessionRecord | undefined {
	if (typeof value !== "object" || value === null || !("relay" in value)) return undefined;
	const { relay } = value;
	if (relay !== null && typeof relay !== "string") return undefined;
	const record: SessionRecord = { relay };
	if ("peerProjects" in value) {
		if (!Array.isArray(value.peerProjects) || !value.peerProjects.every(project => typeof project === "string" && isName(project))) return undefined;
		record.peerProjects = value.peerProjects;
	}
	if ("peerProject" in value) {
		if (typeof value.peerProject !== "string" || !isName(value.peerProject)) return undefined;
		record.peerProject = value.peerProject;
	}
	if ("peerDevice" in value) {
		if (typeof value.peerDevice !== "string" || !isUuid(value.peerDevice)) return undefined;
		record.peerDevice = value.peerDevice;
	}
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

const damaged = (file: string): SessionRecord => ({ relay: null, held: { kind: "unknown", what: `unreadable mesh record ${file}; delete it or start a new conversation with /new` } });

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
			const record = parseRecord(JSON.parse(text)) ?? damaged(file);
			if (record.peerDevice && existsSync(`${file}.private`)) record.peerProjects = [];
			return record;
		} catch {
			return damaged(file);
		}
	}

	/** A local writer must not overwrite another process's record, nor can its restriction be undone by a concurrent save. */
	restrict(id: string): void {
		writePrivate(`${this.#fileOf(id)}.private`, "");
	}

	/** Drops a record, so that a conversation nobody has used yet can be decided again. */
	forget(id: string): void {
		rmSync(this.#fileOf(id), { force: true });
		rmSync(`${this.#fileOf(id)}.private`, { force: true });
	}

	set(id: string, record: SessionRecord): void {
		writePrivate(this.#fileOf(id), `${JSON.stringify({ ...record, updated: this.#now() })}\n`);
	}
}
