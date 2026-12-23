import { Database } from "bun:sqlite";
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
			db.run("PRAGMA journal_mode = WAL");
			db.run("PRAGMA synchronous = FULL");
			db.run("PRAGMA foreign_keys = ON");
			migrate(db);
			db.run("INSERT OR IGNORE INTO meta(id, epoch, restored, clock, catalog_version) VALUES(1, ?, 0, 0, 1)", [crypto.randomUUID()]);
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
	 * Writes a consistent copy that knows it is one: serving it, once restored, starts a new epoch. `files` are the
	 * relay's other files by name, carried inside so that one file restores everything.
	 */
	backup(file: string, files: Readonly<Record<string, string>>): void {
		if (existsSync(file)) throw new Error(`${file} exists already; choose another name`);
		closeSync(openSync(file, "wx", 0o600));
		this.db.run("VACUUM INTO ?", [file]);
		chmodSync(file, 0o600);
		const copy = new Database(file);
		try {
			copy.run("UPDATE meta SET restored = 1");
			copy.run(BACKUP_SCHEMA);
			for (const [name, content] of Object.entries(files)) copy.query(`INSERT INTO ${BACKUP_TABLE}(name, content) VALUES(?, ?)`).run(name, content);
		} finally {
			copy.close();
		}
	}

	close(): void {
		this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		this.db.close();
	}
}

function migrate(db: Database): void {
	const current = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
	if (current > MIGRATIONS.length) throw new Error(`the database is version ${current}, newer than this relay's ${MIGRATIONS.length}; run a newer relay`);
	for (let version = current; version < MIGRATIONS.length; version++) {
		db.transaction(() => {
			db.run(MIGRATIONS[version]);
			db.run(`PRAGMA user_version = ${version + 1}`);
		}).immediate();
	}
}
