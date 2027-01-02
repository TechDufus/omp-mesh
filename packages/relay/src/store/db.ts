import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { BACKUP_SCHEMA, BACKUP_TABLE } from "./backup";
import { MIGRATIONS } from "./schema";

export const DB_FILE = "relay.db";
const BUSY_TIMEOUT_MS = 5000;

export function prepareDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

/** Every table, index, trigger and view, as SQLite wrote it down; spacing aside, which it changes by itself. */
export function schemaOf(db: Database): string[] {
	return db
		.query<{ type: string; name: string; sql: string | null }, []>("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
		.all()
		.map(({ type, name, sql }) => `${type} ${name} ${sql?.replace(/\s+/g, " ") ?? ""}`);
}

/** What a backup made by a relay of this database version holds. */
export function backupSchema(version: number): string[] {
	const db = new Database(":memory:");
	try {
		for (const migration of MIGRATIONS.slice(0, version)) db.run(migration);
		db.run(BACKUP_SCHEMA);
		return schemaOf(db);
	} finally {
		db.close();
	}
}

export class Store {
	readonly db: Database;
	#now: () => number;
	#clock = 0;

	private constructor(db: Database, now: () => number) {
		this.db = db;
		this.#now = now;
	}

	static open(dir: string, now: () => number): Store {
		prepareDir(dir);
		const path = join(dir, DB_FILE);
		if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
		chmodSync(path, 0o600);
		const db = new Database(path);
		try {
			db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
			// Served as it is, a backup would make a new key and cut every machine off.
			if (db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(BACKUP_TABLE)) {
				throw new Error(`${path} is a backup; move it elsewhere and run \`omp-mesh-relay restore <file>\``);
			}
			useWal(db);
			db.run("PRAGMA synchronous = FULL");
			db.run("PRAGMA foreign_keys = ON");
			// Erased text is overwritten, not only unlinked.
			db.run("PRAGMA secure_delete = ON");
			migrate(db);
			db.run("INSERT OR IGNORE INTO meta(id, epoch, restored, clock) VALUES(1, ?, 0, 0)", [crypto.randomUUID()]);
			const store = new Store(db, now);
			store.#clock = db.query<{ clock: number }, []>("SELECT clock FROM meta").get()?.clock ?? 0;
			return store;
		} catch (error) {
			db.close();
			throw error;
		}
	}

	/** The relay's time. It never steps back, not even across a restart. */
	now(): number {
		this.#clock = Math.max(this.#clock, Math.floor(this.#now()));
		return this.#clock;
	}

	/** One `BEGIN IMMEDIATE` transaction. Send nothing from inside: a frame goes out only after the commit. */
	tx<T>(work: (now: number) => T): T {
		return this.db
			.transaction(() => {
				const now = this.now();
				const result = work(now);
				this.db.query("UPDATE meta SET clock = ? WHERE clock < ?").run(now, now);
				return result;
			})
			.immediate();
	}

	epoch(): string {
		const row = this.db.query<{ epoch: string }, []>("SELECT epoch FROM meta").get();
		if (!row) throw new Error("the relay database has no epoch");
		return row.epoch;
	}

	/**
	 * Empties the write-ahead log, which still holds what was erased, into the database. False when a reader is in the
	 * way; it is not waited for, since messages would wait with it.
	 */
	checkpoint(): boolean {
		this.db.run("PRAGMA busy_timeout = 0");
		try {
			return this.db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0;
		} finally {
			this.db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		}
	}

	close(): void {
		const now = this.now();
		this.db.query("UPDATE meta SET clock = ? WHERE clock < ?").run(now, now);
		this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		this.db.close();
	}
}

/** SQLite does not wait, as `busy_timeout` asks, when another process switches the same new file at this moment. */
function useWal(db: Database): void {
	for (const end = Date.now() + BUSY_TIMEOUT_MS; ; Bun.sleepSync(10)) {
		try {
			db.run("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY" || Date.now() > end) throw error;
		}
	}
}

function migrate(db: Database): void {
	const version = () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
	const step = db.transaction(() => {
		// Read under the lock: another process may be upgrading the same file.
		const current = version();
		if (current >= MIGRATIONS.length) return;
		db.run(MIGRATIONS[current]);
		db.run(`PRAGMA user_version = ${current + 1}`);
	});
	while (version() < MIGRATIONS.length) step.immediate();
	const current = version();
	if (current > MIGRATIONS.length) throw new Error(`the database is version ${current}, newer than this relay's ${MIGRATIONS.length}; run a newer relay`);
}
