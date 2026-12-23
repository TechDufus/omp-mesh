/** The relay's two files beside its database, and putting a data directory back from a backup of all three. */
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupSchema, DB_FILE, prepareDir, schemaOf } from "./db";
import { MIGRATIONS } from "./schema";

export const KEY_FILE = "relay.key";
/** Every key that was ever removed, so that putting back an older database cannot let one in again. */
export const REVOKED_FILE = "revoked.json";
/** Where a backup carries the other two files. A database with this table is a backup, not something to serve. */
export const BACKUP_TABLE = "backup_files";
export const BACKUP_SCHEMA = `CREATE TABLE ${BACKUP_TABLE}(name TEXT PRIMARY KEY, content TEXT NOT NULL) STRICT`;

export function parseRevoked(text: string, path: string): string[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		// Said below, with the file's name.
	}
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
 * The files a backup carries. The database is taken only when it holds exactly what this relay would have made: a
 * trigger or a view slipped into it could undo what the relay does later. Only reads.
 */
function inspect(file: string): Map<string, string> {
	const notABackup = `${file} is not a backup made by omp-mesh-relay`;
	if (!existsSync(file)) throw new Error(`cannot read ${file}: no such file or directory`);
	let db: Database;
	let version: number;
	let held: string[];
	try {
		db = new Database(file, { readonly: true });
		version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
		held = schemaOf(db);
	} catch (error) {
		throw new Error(`${notABackup}, or cannot be read: ${fileReason(error)}`);
	}
	try {
		if (version > MIGRATIONS.length) {
			throw new Error(`${file} is from a newer relay (database version ${version}, this one knows ${MIGRATIONS.length}); restore it with that version`);
		}
		const made = version > 0 ? backupSchema(version) : [];
		if (held.length !== made.length || held.some((entry, i) => entry !== made[i])) throw new Error(notABackup);
		return new Map(db.query<{ name: string; content: string }, []>(`SELECT name, content FROM ${BACKUP_TABLE}`).all().map(row => [row.name, row.content]));
	} finally {
		db.close();
	}
}

/**
 * Puts a backup into `dir`, which must not hold a database. Revocations already there are kept beside the backup's,
 * so nothing removed since the backup was made comes back. No relay may be serving `dir`. Everything is checked
 * before anything is written.
 */
export function restoreBackup(dir: string, file: string): void {
	const path = join(dir, DB_FILE);
	for (const left of [path, `${path}-wal`, `${path}-shm`]) {
		if (existsSync(left)) throw new Error(`${left} exists; move it out of the way first, and leave revoked.json where it is`);
	}
	const files = inspect(file);
	const key = files.get(KEY_FILE);
	const revoked = files.get(REVOKED_FILE);
	if (key === undefined || revoked === undefined) throw new Error(`${file} is not a backup made by omp-mesh-relay`);
	const keyPath = join(dir, KEY_FILE);
	if (existsSync(keyPath) && readFileSync(keyPath, "utf8") !== key) throw new Error(`${keyPath} is another relay's key; restore into another directory`);
	const revokedPath = join(dir, REVOKED_FILE);
	const keys = new Set(parseRevoked(revoked, `the list of removed devices in ${file}`));
	if (existsSync(revokedPath)) for (const each of parseRevoked(readFileSync(revokedPath, "utf8"), revokedPath)) keys.add(each);

	prepareDir(dir);
	const staging = `${path}.restoring`;
	try {
		copyFileSync(file, staging);
		chmodSync(staging, 0o600);
		const db = new Database(staging);
		try {
			db.run(`DROP TABLE ${BACKUP_TABLE}`);
		} finally {
			db.close();
		}
		writeRevoked(revokedPath, keys);
		writeFileSync(keyPath, key, { mode: 0o600 });
		renameSync(staging, path);
	} finally {
		rmSync(staging, { force: true });
	}
}
