/** The relay's two files beside its database, and putting a data directory back from a backup of all three. */
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DB_FILE, prepareDir } from "./db";

export const KEY_FILE = "relay.key";
/** Every key that was ever removed, so that putting back an older database cannot let one in again. */
export const REVOKED_FILE = "revoked.json";
/** Where a backup carries the other two files. A database with this table is a backup, not something to serve. */
export const BACKUP_TABLE = "backup_files";

export function parseRevoked(text: string, path: string): string[] {
	const value: unknown = JSON.parse(text);
	const keys = typeof value === "object" && value !== null ? Reflect.get(value, "keys") : undefined;
	if (!Array.isArray(keys) || !keys.every(key => typeof key === "string")) throw new Error(`${path} is damaged; repair it before serving, or revoked devices could return`);
	return keys;
}

export const revokedText = (keys: ReadonlySet<string>): string => JSON.stringify({ keys: [...keys] });

export function writeRevoked(path: string, keys: ReadonlySet<string>): void {
	writeFileSync(`${path}.tmp`, revokedText(keys), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

/** A file problem in words; anything else as it says itself. */
export function fileReason(error: unknown): string {
	const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
	if (code === "ENOENT") return "no such file or directory";
	if (code === "EACCES" || code === "EPERM") return "permission denied";
	if (code === "EISDIR") return "it is a directory";
	if (code === "ENOTDIR") return "a part of the path is not a directory";
	if (code === "ENOSPC") return "the disk is full";
	return error instanceof Error ? error.message : String(error);
}

/**
 * Puts a backup into `dir`, which must not hold a database. Revocations already there are kept beside the backup's,
 * so nothing removed since the backup was made comes back. No relay may be serving `dir`.
 */
export function restoreBackup(dir: string, file: string): void {
	const path = join(dir, DB_FILE);
	for (const left of [path, `${path}-wal`, `${path}-shm`]) {
		if (existsSync(left)) throw new Error(`${left} exists; move it out of the way first, and leave revoked.json where it is`);
	}
	const notABackup = `${file} is not a backup made by omp-mesh-relay`;
	prepareDir(dir);
	const staging = `${path}.restoring`;
	try {
		try {
			copyFileSync(file, staging);
		} catch (error) {
			throw new Error(`cannot read ${file}: ${fileReason(error)}`);
		}
		chmodSync(staging, 0o600);
		let files: Map<string, string>;
		const db = new Database(staging);
		try {
			const found = db.query<{ name: string; content: string }, []>(`SELECT name, content FROM ${BACKUP_TABLE}`).all();
			files = new Map(found.map(row => [row.name, row.content]));
			db.run(`DROP TABLE ${BACKUP_TABLE}`);
		} catch {
			throw new Error(notABackup);
		} finally {
			db.close();
		}
		const key = files.get(KEY_FILE);
		const revoked = files.get(REVOKED_FILE);
		if (key === undefined || revoked === undefined) throw new Error(notABackup);
		const keyPath = join(dir, KEY_FILE);
		if (existsSync(keyPath) && readFileSync(keyPath, "utf8") !== key) throw new Error(`${keyPath} is another relay's key; restore into another directory`);
		const revokedPath = join(dir, REVOKED_FILE);
		const keys = new Set(parseRevoked(revoked, file));
		if (existsSync(revokedPath)) for (const each of parseRevoked(readFileSync(revokedPath, "utf8"), revokedPath)) keys.add(each);
		writeRevoked(revokedPath, keys);
		writeFileSync(keyPath, key, { mode: 0o600 });
		renameSync(staging, path);
	} finally {
		rmSync(staging, { force: true });
	}
}
