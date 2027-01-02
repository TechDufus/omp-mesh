/** The relay's two files beside its database, and writing and restoring a backup of all three. */
import { constants, Database } from "bun:sqlite";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Role, ROLES } from "@omp-mesh/api";
import { backupSchema, DB_FILE, prepareDir, schemaOf } from "./db";
import { MIGRATIONS } from "./schema";

export const KEY_FILE = "relay.key";
/** What was taken away, so that putting back an older database cannot give it again. */
export const REVOKED_FILE = "revoked.json";
/** Where a backup carries the other two files. A database with this table is a backup, not something to serve. */
export const BACKUP_TABLE = "backup_files";
export const BACKUP_SCHEMA = `CREATE TABLE ${BACKUP_TABLE}(name TEXT PRIMARY KEY, content TEXT NOT NULL) STRICT`;

/** A person whose role was lowered, who was suspended or removed: how they stood after the latest such change. */
export interface PersonMark {
	role: Role;
	suspended: boolean;
	removed: boolean;
	/** The last day whose numbers an owner deleted. */
	erased?: number;
	/** The day their access by invitation ends, as last set. */
	ends?: number;
}

export interface Revoked {
	/** Keys of every device that was ever removed. */
	keys: string[];
	/** By member id. */
	people: Record<string, PersonMark>;
	/** Ids of invitations that were used or withdrawn. */
	invitations: string[];
	/** GitHub accounts that were unlinked: `<server> <account id> <member id>`. */
	unlinked: string[];
	/** Credential ids of passkeys that were removed. */
	passkeys: string[];
	/** Highest mail directory revision given out, even since the last backup. */
	mailRevision?: number;
}

export function parseRevoked(text: string, path: string): Revoked {
	const damaged = () => new Error(`${path} is damaged; repair it before serving, or revoked devices could return`);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw damaged();
	}
	if (typeof value !== "object" || value === null) throw damaged();
	const keys: unknown = Reflect.get(value, "keys");
	const marks: unknown = Reflect.get(value, "people") ?? {};
	const invitations: unknown = Reflect.get(value, "invitations") ?? [];
	const unlinked: unknown = Reflect.get(value, "unlinked") ?? [];
	const passkeys: unknown = Reflect.get(value, "passkeys") ?? [];
	const mailRevision: unknown = Reflect.get(value, "mailRevision");
	if (mailRevision !== undefined && (typeof mailRevision !== "number" || !Number.isSafeInteger(mailRevision) || mailRevision < 1)) throw damaged();
	const texts = (list: unknown): list is string[] => Array.isArray(list) && list.every(each => typeof each === "string");
	if (!texts(keys) || !texts(invitations) || !texts(unlinked) || !texts(passkeys) || typeof marks !== "object" || marks === null) throw damaged();
	const people: Record<string, PersonMark> = {};
	for (const [id, mark] of Object.entries(marks)) {
		if (typeof mark !== "object" || mark === null) throw damaged();
		const role = ROLES.find(each => each === Reflect.get(mark, "role"));
		const suspended: unknown = Reflect.get(mark, "suspended");
		const removed: unknown = Reflect.get(mark, "removed");
		const erased: unknown = Reflect.get(mark, "erased");
		const ends: unknown = Reflect.get(mark, "ends");
		if (role === undefined || typeof suspended !== "boolean" || typeof removed !== "boolean") throw damaged();
		if ((erased !== undefined && typeof erased !== "number") || (ends !== undefined && typeof ends !== "number")) throw damaged();
		people[id] = { role, suspended, removed, erased, ends };
	}
	return { keys, people, invitations, unlinked, passkeys, mailRevision };
}

export const revokedText = (revoked: Revoked): string => JSON.stringify(revoked);

export function writeRevoked(path: string, revoked: Revoked): void {
	writeFileSync(`${path}.tmp`, revokedText(revoked), { mode: 0o600, flush: true });
	renameSync(`${path}.tmp`, path);
}

let cachedDefinitions: { type: string; name: string; sql: string }[] | undefined;

/** Use only our own definitions. Install triggers after the rows, lest they change versions as we copy. */
function definitions() {
	if (cachedDefinitions !== undefined) return cachedDefinitions;
	const db = new Database(":memory:");
	try {
		for (const migration of MIGRATIONS) db.run(migration);
		cachedDefinitions = db.query<{ type: string; name: string; sql: string }, []>("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type <> 'table'").all();
		return cachedDefinitions;
	} finally {
		db.close();
	}
}

/** One read snapshot. Not even the staging file or its journal ever holds a body, session or sign-in code. */
function copyData(database: string, staging: string, files: Readonly<Record<string, string>>): void {
	const copy = new Database(staging, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_URI);
	try {
		copy.run("PRAGMA journal_mode = DELETE");
		copy.run("PRAGMA foreign_keys = OFF"); // Tables need not be copied in reference order.
		copy.run("ATTACH DATABASE ? AS live", [`${pathToFileURL(database).href}?mode=ro`]);
		const schema = definitions();
		copy.transaction(() => {
			if (copy.query<{ user_version: number }, []>("PRAGMA live.user_version").get()?.user_version !== MIGRATIONS.length) throw new Error("the relay database version changed");
			for (const { type, name, sql } of schema) {
				copy.run(sql);
				if (type !== "table") continue;
				let columns = "*";
				if (name === "envelopes") {
					columns = copy.query<{ name: string }, []>("PRAGMA main.table_info(envelopes)").all()
						.map(({ name }) => name === "body" || name === "sig" || name === "fingerprint" ? "''" : name).join(", ");
				}
				// Even for an empty table, require the source to have the expected shape.
				const empty = name === "sessions" || name === "owner_links" || name === "passkey_codes";
				copy.run(`INSERT INTO main.${name} SELECT ${columns} FROM live.${name}${empty ? " WHERE 0" : ""}`);
			}
			copy.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
			copy.run("UPDATE meta SET restored = 1");
			copy.run(BACKUP_SCHEMA);
			for (const [name, content] of Object.entries(files)) copy.query(`INSERT INTO ${BACKUP_TABLE}(name, content) VALUES(?, ?)`).run(name, content);
		})();
	} finally {
		copy.close(true);
	}
}

/** Publish only the closed, complete backup. A hard link, unlike rename, cannot replace a racing writer's file. */
export function writeBackup(database: string, file: string, files: Readonly<Record<string, string>>): void {
	const taken = () => new Error(`${file} exists already; choose another name`);
	if (existsSync(file)) throw taken();
	const dir = mkdtempSync(join(dirname(file), ".backup-"));
	try {
		const staging = join(dir, "copy");
		closeSync(openSync(staging, "wx", 0o600));
		copyData(database, staging, files);
		try {
			linkSync(staging, file);
		} catch (error) {
			if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "EEXIST") throw taken();
			throw error;
		}
	} finally {
		// Includes any SQLite sidecars left by a failed write.
		rmSync(dir, { recursive: true, force: true });
	}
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
	let merged = parseRevoked(revoked, `the list of removed devices in ${file}`);
	if (existsSync(revokedPath)) {
		const kept = parseRevoked(readFileSync(revokedPath, "utf8"), revokedPath);
		merged = {
			keys: [...new Set([...merged.keys, ...kept.keys])],
			// The directory's file is the newer word on everyone it names.
			people: { ...merged.people, ...kept.people },
			invitations: [...new Set([...merged.invitations, ...kept.invitations])],
			unlinked: kept.unlinked,
			passkeys: [...new Set([...merged.passkeys, ...kept.passkeys])],
			mailRevision: Math.max(merged.mailRevision ?? 0, kept.mailRevision ?? 0) || undefined,
		};
	}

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
		writeRevoked(revokedPath, merged);
		writeFileSync(keyPath, key, { mode: 0o600 });
		renameSync(staging, path);
	} finally {
		rmSync(staging, { force: true });
	}
}
