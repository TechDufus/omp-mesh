/** What the database and its backups hold: text for a day, nothing of a session, and older files that upgrade in place. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@omp-mesh/api";
import { DAY, exportKey, generateKey, HOUR } from "@omp-mesh/protocol";
import { startRelay } from "../src/server";
import { BACKUP_SCHEMA, restoreBackup } from "../src/store/backup";
import { MIGRATIONS } from "../src/store/schema";
import { type Device, Mesh } from "./harness";

/** A body no other byte of a database could spell by chance. */
const SECRET = "quartz-zebra-7731-umbrella";

let mesh: Mesh;
afterEach(() => mesh?.stop());

const holds = (file: string): boolean => existsSync(file) && readFileSync(file).includes(SECRET);

async function ownerSecrets(name: string) {
	const { message } = await mesh.admin({ cmd: "console", name });
	const base = mesh.relay.url.replace(/^ws/, "http");
	const opened = await fetch(`${base}/api/v1/session`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ token: message?.split("=")[1] }) });
	const cookie = opened.headers.get("set-cookie")?.split(";")[0] ?? "";
	const browser = () => createClient({ base: mesh.relay.url.replace(/^ws/, "http"), headers: { cookie, origin: mesh.relay.url.replace(/^ws/, "http") } });
	const made = await browser()("keys.create", { id: crypto.randomUUID(), name: "reader", scopes: ["people:read"] });
	const key = () => createClient({ base: mesh.relay.url.replace(/^ws/, "http"), headers: { authorization: `Bearer ${made.secret}` } });
	return { browser, key };
}

describe("message text", () => {
	test("is gone from the file a day after sending, whatever became of the message, and a repeat is still known", async () => {
		mesh = await Mesh.team();
		const alice = await mesh.open(await mesh.device("alice"));
		const bob = await mesh.open(await mesh.device("bob"));
		const read = alice.envelope({ to: "bob@web-app", project: "web-app", body: SECRET });
		await alice.post(read);
		const grant = await bob.accept(read.id);
		await bob.ack(read.id, grant.attempt, "recorded");
		const waiting = alice.envelope({ to: "bob@web-app", project: "web-app", body: SECRET });
		await alice.post(waiting);

		mesh.advance(DAY - 1);
		const held = () => {
			const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
			const rows = db.query<{ body: string; sig: string; fingerprint: string }, []>("SELECT body, sig, fingerprint FROM envelopes").all();
			db.close();
			return rows;
		};
		expect(held().map(row => row.body)).toEqual([SECRET, SECRET]);
		mesh.advance(1);
		expect(held()).toEqual([
			{ body: "", sig: "", fingerprint: "" },
			{ body: "", sig: "", fingerprint: "" },
		]);
		expect([holds(join(mesh.dir, "relay.db")), holds(join(mesh.dir, "relay.db-wal"))]).toEqual([false, false]);
		// The same id again, even signed anew over other words, is the message it was.
		expect(await alice.post(alice.envelope({ to: "bob@web-app", project: "web-app", id: read.id, body: "other" }))).toEqual({ id: read.id, state: "recorded" });
	});

	test("is not in a backup, nor is a session", async () => {
		mesh = await Mesh.team();
		await ownerSecrets("olga");
		const alice = await mesh.open(await mesh.device("alice"));
		await alice.say({ to: "bob@web-app", project: "web-app", body: SECRET });
		const out = mkdtempSync(join(mesh.dir, "out-"));
		const file = join(out, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		expect(readdirSync(out)).toEqual(["backup.db"]);
		expect(holds(file)).toBe(false);
		const db = new Database(file, { readonly: true });
		expect(db.query("SELECT body, sig, fingerprint FROM envelopes").all()).toEqual([{ body: "", sig: "", fingerprint: "" }]);
		expect(db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
		db.close();
	});

	test("a failed backup leaves no message bytes or partial file", async () => {
		mesh = await Mesh.team();
		const alice = await mesh.open(await mesh.device("alice"));
		await alice.say({ to: "bob@web-app", project: "web-app", body: SECRET });
		// Damage a later table. The old copy-then-redact path rolled back the redaction, not the copy.
		const db = new Database(join(mesh.dir, "relay.db"));
		db.run("DROP TABLE passkey_codes");
		db.close();
		const out = mkdtempSync(join(mesh.dir, "out-"));
		const file = join(out, "backup.db");
		await expect(mesh.admin({ cmd: "backup", file })).rejects.toThrow("passkey_codes");
		expect(holds(file)).toBe(false);
		expect(readdirSync(out)).toEqual([]);
	});

	test("a backup never replaces an existing file", async () => {
		mesh = await Mesh.team();
		const out = mkdtempSync(join(mesh.dir, "out-"));
		const file = join(out, "backup.db");
		writeFileSync(file, "keep this");
		await expect(mesh.admin({ cmd: "backup", file })).rejects.toThrow("exists already");
		expect(readFileSync(file, "utf8")).toBe("keep this");

		// A dangling link passes the early existence check but blocks publication after the copy.
		const link = join(out, "link.db");
		symlinkSync("missing", link);
		await expect(mesh.admin({ cmd: "backup", file: link })).rejects.toThrow("exists already");
		expect(readlinkSync(link)).toBe("missing");
		expect(readdirSync(out).sort()).toEqual(["backup.db", "link.db"]);
	});
});

test("a restored backup gives nobody back a session, a key, a role or a lifted suspension", async () => {
	mesh = await Mesh.team();
	const { browser, key } = await ownerSecrets("olga");
	await mesh.admin({ cmd: "member-role", name: "alice", role: "admin" });
	const file = join(mesh.dir, "backup.db");
	await mesh.admin({ cmd: "backup", file });
	await mesh.admin({ cmd: "member-role", name: "alice", role: "member" });
	await mesh.admin({ cmd: "member-suspend", name: "bob", suspended: true });
	await mesh.admin({ cmd: "member-remove", name: "carol", projects: [] });

	await mesh.relay.stop();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
	restoreBackup(mesh.dir, file);
	await mesh.boot();

	await expect(browser()("me.get", {})).rejects.toMatchObject({ status: 401 });
	await expect(key()("people.list", {})).rejects.toMatchObject({ status: 401 });
	const members = (await mesh.admin({ cmd: "status" })).status?.members.map(m => [m.name, m.role, m.suspended]);
	expect(members).toEqual([
		["alice", "member", false],
		["bob", "member", true],
		["olga", "owner", false],
	]);
});

/** A database as the phase 1 relay left it: Alice on the listed project web-app, with a machine and yesterday's message. */
function phaseOne(path: string, device: Device, now: number): void {
	const db = new Database(path);
	for (const migration of MIGRATIONS.slice(0, 3)) db.run(migration);
	db.run("PRAGMA user_version = 3");
	db.query("INSERT INTO meta(id, epoch, restored, clock) VALUES(1, ?, 0, ?)").run(crypto.randomUUID(), now);
	db.query("INSERT INTO members(id, name, created_at) VALUES('m', 'alice', 1)").run();
	db.run("INSERT INTO projects(id, name, hidden, created_at) VALUES('p', 'web-app', 0, 1)");
	db.run("INSERT INTO project_remotes(project_id, repo) VALUES('p', 'github.com/acme/web-app')");
	db.run("INSERT INTO project_members(project_id, member_id) VALUES('p', 'm')");
	db.query("INSERT INTO devices(id, member_id, name, key, next_handle, created_at) VALUES(?, 'm', 'laptop', ?, 2, 1)").run(device.id, device.key.publicKey);
	db.run("INSERT INTO agents(id, device_id, member_id, agent_key, handle, instance, online, opened_at, last_seen_at) SELECT 'a', id, 'm', 'k', 'laptop.1', 'i', 0, 1, 1 FROM devices");
	db.query(
		`INSERT INTO envelopes(id, from_member, from_agent, from_device, from_address, from_project, on_project, kind, to_text, project, body, hops, sent_at, sig, fingerprint, accepted_at, expires_at)
		 SELECT 'e', 'm', 'a', id, 'alice@laptop.1', 'web-app', 1, 'message', 'alice@web-app', 'web-app', ?, 0, 1, 's', 'f', ?, ? FROM devices`,
	).run(SECRET, now - 2 * DAY, now - DAY);
	db.run("INSERT INTO deliveries(envelope_id, from_member, from_agent, bytes, to_member, anyone, project_id, state, expires_at) VALUES('e', 'm', 'a', 1, 'm', 0, 'p', 'recorded', 1)");
	db.query("INSERT INTO audit(at, actor, action, subject) VALUES(1, 'cli', 'member_add', 'alice'), (2, ?, 'enroll', 'x'), (3, 'gone', 'revoke', 'x')").run(device.id);
	db.close();
}

const oldDevice = (): Device => ({ member: "alice", id: crypto.randomUUID(), name: "laptop", key: generateKey() });

/** What a phase 1 directory must still be after the upgrade. */
async function upgraded(device: Device): Promise<void> {
	const peer = await mesh.open(device);
	expect(peer.welcome).toMatchObject({ joined: ["web-app"], vouched: true });
	const status = (await mesh.admin({ cmd: "status" })).status;
	expect(status?.members).toMatchObject([{ name: "alice", role: "member", suspended: false, projects: ["web-app"] }]);
	// What existed keeps who saw it.
	expect(status?.projects).toEqual([{ name: "web-app", hidden: false, archived: false, remotes: ["github.com/acme/web-app"] }]);
	mesh.advance(HOUR);
	expect(holds(join(mesh.dir, "relay.db"))).toBe(false);
}

describe("an older file", () => {
	test("a phase 1 database upgrades in place", async () => {
		mesh = new Mesh();
		const device = oldDevice();
		phaseOne(join(mesh.dir, "relay.db"), device, mesh.time);
		await mesh.boot();
		await upgraded(device);
		const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
		// What an old entry's actor was is read where it can be told, and never guessed.
		expect(db.query("SELECT actor_kind, actor_person FROM audit WHERE at IN (1, 2, 3) ORDER BY at").all()).toEqual([
			{ actor_kind: "cli", actor_person: null },
			{ actor_kind: "machine", actor_person: "m" },
			{ actor_kind: "unknown", actor_person: null },
		]);
		db.close();
	});

	test("several processes may open a new or an old database at once", async () => {
		const store = join(import.meta.dir, "../src/store/db.ts");
		const open = `const { Store } = await import(${JSON.stringify(store)}); await Bun.sleep(Number(process.argv[2]) - Date.now()); Store.open(process.argv[1], Date.now).close();`;
		for (const steps of [0, 3]) {
			const dir = mkdtempSync(join(tmpdir(), "mesh-race-"));
			try {
				const db = new Database(join(dir, "relay.db"));
				for (const migration of MIGRATIONS.slice(0, steps)) db.run(migration);
				db.run(`PRAGMA user_version = ${steps}`);
				db.close();
				const start = String(Date.now() + 700);
				const openers = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", open, dir, start], { stdout: "ignore", stderr: "pipe" }));
				const errors = await Promise.all(openers.map(async proc => ((await proc.exited) === 0 ? "" : new Response(proc.stderr).text())));
				expect(errors.filter(Boolean)).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	}, 20_000);

	test("a phase 1 backup restores and upgrades", async () => {
		mesh = new Mesh();
		const device = oldDevice();
		const from = mkdtempSync(join(tmpdir(), "mesh-old-"));
		const file = join(from, "backup.db");
		phaseOne(file, device, mesh.time);
		const db = new Database(file);
		db.run("UPDATE meta SET restored = 1");
		db.run(BACKUP_SCHEMA);
		db.query("INSERT INTO backup_files(name, content) VALUES('relay.key', ?), ('revoked.json', ?)").run(exportKey(generateKey()), '{"keys":[]}');
		db.close();
		restoreBackup(mesh.dir, file);
		rmSync(from, { recursive: true, force: true });
		mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time });
		await upgraded(device);
	});

	test("a damaged list of what was taken away is not served", async () => {
		mesh = await Mesh.team();
		await mesh.relay.stop();
		for (const bad of [{ people: { x: { role: "king" } } }, { mailRevision: 0 }, { mailRevision: Number.MAX_SAFE_INTEGER + 1 }]) {
			writeFileSync(join(mesh.dir, "revoked.json"), JSON.stringify({ keys: [], ...bad }));
			await expect(mesh.boot()).rejects.toThrow("is damaged");
		}
		writeFileSync(join(mesh.dir, "revoked.json"), '{"keys":[]}');
		await mesh.boot();
	});
});
