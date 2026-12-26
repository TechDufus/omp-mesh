import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { CLOCK_SKEW_MS, isMemberName, isName, isUuid, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS } from "@omp-mesh/protocol";
import { isSealingKey } from "./sealed-mail";

export interface PeerContact {
	readonly project: string;
	readonly member: string;
	readonly key: string;
	readonly encryptionKey: string;
}

/** The operator's pins, not the relay's directory. Duplicate identities must not pick a key by array order. */
export function peerContacts(raw: unknown, ownMember: string): readonly PeerContact[] {
	if (!Array.isArray(raw) || !isMemberName(ownMember)) return [];
	const pins = new Map<string, PeerContact | null>();
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") return [];
		const { project, member, key, encryptionKey } = entry as Record<string, unknown>;
		if (typeof project !== "string" || !isName(project) || typeof member !== "string" || !isMemberName(member) || member === ownMember) return [];
		if (typeof key !== "string" || key.length !== 43 || !isSealingKey(encryptionKey)) return [];
		const bytes = Buffer.from(key, "base64url");
		if (bytes.length !== 32 || bytes.toString("base64url") !== key) return [];
		const address = `${member}@${project}`;
		pins.set(address, pins.has(address) ? null : { project, member, key, encryptionKey });
	}
	return [...pins.values()].filter(pin => pin !== null);
}

// Keep a spent signature ID across even the full future-to-past wire clock tolerance, not just the wake rate windows.
const REPLAY_MS = 2 * CLOCK_SKEW_MS;

/** One device-local budget shared by every opted-in process using this relay folder. */
export class PeerWakeBudget {
	#db?: Database;
	#reserve?: (member: string, delivery: string, now: number) => boolean;

	constructor(relayDir: string) {
		let opened: Database | undefined;
		try {
			const path = join(relayDir, "peer-wakes.sqlite");
			const db = (opened = new Database(path));
			chmodSync(path, 0o600);
			db.run("PRAGMA busy_timeout = 100");
			db.run("PRAGMA synchronous = FULL");
			db.transaction(() => {
				db.run("CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
				db.run("INSERT OR IGNORE INTO clock VALUES (1, 0)");
				db.run("CREATE TABLE IF NOT EXISTS wakes (delivery TEXT PRIMARY KEY NOT NULL, member TEXT NOT NULL, at INTEGER NOT NULL)");
			}).immediate();
			const advance = db.query("UPDATE clock SET at = ? WHERE id = 1 AND at <= ?");
			const expire = db.query("DELETE FROM wakes WHERE at < ?");
			const count = db.query<{ sender: number; total: number }, [string, number, number]>(
				"SELECT count(CASE WHEN member = ? AND at > ? THEN 1 END) AS sender, count(*) AS total FROM wakes WHERE at > ?",
			);
			const spend = db.query("INSERT OR IGNORE INTO wakes VALUES (?, ?, ?)");
			this.#reserve = db.transaction((member: string, delivery: string, now: number) => {
				// Keep the last observed wall time on disk, including denials, so moving it back cannot reopen the budget.
				if (!advance.run(now, now).changes) return false;
				expire.run(now - REPLAY_MS);
				const used = count.get(member, now - RUNS_PER_SENDER_WINDOW_MS, now - RUNS_TOTAL_WINDOW_MS);
				if (!used || used.sender >= RUNS_PER_SENDER || used.total >= RUNS_TOTAL) return false;
				return spend.run(delivery, member, now).changes === 1;
			}).immediate;
			this.#db = db;
		} catch {
			opened?.close();
		}
	}

	reserve(member: string, delivery: string, now: number): boolean {
		if (!isMemberName(member) || !isUuid(delivery) || !Number.isSafeInteger(now) || now < 0) return false;
		try {
			return this.#reserve?.(member, delivery, now) ?? false;
		} catch {
			return false;
		}
	}

	close(): void {
		this.#reserve = undefined;
		this.#db?.close();
		this.#db = undefined;
	}
}
