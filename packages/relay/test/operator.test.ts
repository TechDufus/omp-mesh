/** What the operator and a person's own machines rely on: backups, invites, leaving, honest receipts, the command line. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOSE, generateKey, HOUR, MESSAGE_TTL_MS, MINUTE, newNonce, PROTO, SENDS_PER_MINUTE, SETTLE_MS, signStatement, toName } from "@omp-mesh/protocol";
import type { AdminCommand } from "../src/admin";
import { startRelay } from "../src/server";
import { restoreBackup } from "../src/store/backup";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
let log: string[];

beforeEach(async () => {
	mesh = await Mesh.team();
	log = [];
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };

async function leave(device: Device): Promise<string> {
	const { client, nonce, challenge } = await mesh.challenge();
	const sig = signStatement(device.key, ["leave", mesh.relay.relayKey, nonce, challenge.nonce, device.id]);
	client.write({ t: "leave", device: device.id, sig });
	await client.next("left");
	return `${await client.closed}`;
}

/** The newest `waiting` count and `landed` items a conversation has been sent. */
async function latest(peer: Peer) {
	await peer.sync();
	return {
		waiting: (await peer.drain("waiting")).at(-1)?.count,
		landed: (await peer.drain("landed")).at(-1)?.items.map(item => [item.delivery, item.outcome]),
	};
}

describe("backup and restore", () => {
	const wipe = () => {
		for (const name of ["relay.db", "relay.db-wal", "relay.db-shm"]) rmSync(join(mesh.dir, name), { force: true });
	};

	test("one file restores the relay into an empty directory: same key, and what was removed stays removed", async () => {
		const laptop = await mesh.device("alice");
		const stolen = await mesh.device("alice", "stolen");
		await mesh.admin({ cmd: "revoke", member: "alice", device: "stolen" });
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const key = mesh.relay.relayKey;

		const fresh = mkdtempSync(join(tmpdir(), "mesh-restore-"));
		await mesh.relay.stop();
		try {
			restoreBackup(fresh, file);
			for (const name of ["relay.db", "relay.key", "revoked.json"]) expect(statSync(join(fresh, name)).mode & 0o777).toBe(0o600);
			// The restored directory replaces the old one, so nothing of the old one helps.
			for (const name of ["relay.db", "relay.db-wal", "relay.db-shm", "relay.key", "revoked.json"]) rmSync(join(mesh.dir, name), { force: true });
			for (const name of ["relay.db", "relay.key", "revoked.json"]) copyFileSync(join(fresh, name), join(mesh.dir, name));
		} finally {
			rmSync(fresh, { recursive: true, force: true });
		}
		await mesh.boot();
		expect(mesh.relay.relayKey).toBe(key);
		await mesh.open(laptop);
		await expect(mesh.open(stolen)).rejects.toThrow("removed");
	});

	test("a removal made after the backup survives restoring it in place", async () => {
		const laptop = await mesh.device("alice");
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		await mesh.admin({ cmd: "revoke", member: "alice", device: "laptop" });
		await mesh.relay.stop();
		wipe();
		restoreBackup(mesh.dir, file);
		await mesh.boot();
		await expect(mesh.open(laptop)).rejects.toThrow("removed");
	});

	test("a backup is not served as it is, and restore overwrites nothing", async () => {
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		await mesh.relay.stop();
		expect(() => restoreBackup(mesh.dir, file)).toThrow("exists; move it out of the way");
		wipe();
		expect(() => restoreBackup(mesh.dir, join(mesh.dir, "relay.key"))).toThrow("is not a backup");
		copyFileSync(file, join(mesh.dir, "relay.db"));
		await expect(mesh.boot()).rejects.toThrow("is a backup");
		wipe();
		restoreBackup(mesh.dir, file);
		await mesh.boot();
	});
});

describe("invite", () => {
	test("a name that is not a member is refused and creates nobody", async () => {
		const reply = await mesh.request({ cmd: "invite", member: "allice" });
		expect(reply).toMatchObject({ ok: false, error: expect.stringContaining("no member allice") });
		const status = (await mesh.admin({ cmd: "status" })).status;
		expect(status?.members.map(member => member.name)).toEqual(["alice", "bob", "carol"]);
	});

	test("warns when the member already has a machine", async () => {
		expect((await mesh.admin({ cmd: "invite", member: "alice" })).warning).toBeUndefined();
		await mesh.device("alice");
		expect((await mesh.admin({ cmd: "invite", member: "alice" })).warning).toContain("alice already has laptop");
	});
});

describe("leaving", () => {
	test("removes only that machine, and gives back what it never settled", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		bob.write({ t: "invite" });
		const code = await bob.next("code");
		const added = await (await mesh.enroll(code, generateKey(), "desk")).next("enrolled");
		expect(added.others).toBe(1);
		const alice = await mesh.open(await mesh.device("alice"));
		const sent = await alice.say(toBob);
		await bob.accept(sent.id);

		expect(await leave(bob.device)).toBe("1000");
		expect((await bob.next("error")).code).toBe("removed");
		expect(await bob.closed).toBe(CLOSE.revoked);
		await expect(mesh.open(bob.device)).rejects.toThrow("removed");
		expect(await alice.stateOf(sent.id)).toBe("pending");
		const status = (await mesh.admin({ cmd: "status" })).status;
		expect(status?.members.find(member => member.name === "bob")?.devices.map(d => [d.name, d.revoked]).sort()).toEqual([
			["desk", false],
			["laptop", true],
		]);
	});
});

describe("what the other side is told", () => {
	test("another protocol version is refused with the relay's own, then closed", async () => {
		const client = await mesh.connect();
		client.write({ t: "hi", proto: PROTO + 1, nonce: newNonce() });
		expect(await client.next("error")).toMatchObject({ code: "unsupported", proto: PROTO });
		expect(await client.closed).toBe(CLOSE.version);
	});

	test("over the send limit, it says when to try again", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		for (let i = 0; i < SENDS_PER_MINUTE; i++) alice.write({ t: "send", envelope: alice.envelope(toBob) });
		await alice.sync();
		mesh.time += 1000;
		const over = alice.envelope(toBob);
		alice.write({ t: "send", envelope: over });
		expect(await alice.next("error", e => e.id === over.id)).toMatchObject({ code: "rate_limited", retry_after_ms: MINUTE - 1000 });
	});

	test("a message held for the person reaches its sender, before and after the grant, and is counted", async () => {
		const laptop = await mesh.device("bob");
		const alice = await mesh.open(await mesh.device("alice"));
		const bob = await mesh.open(laptop);
		const early = await alice.say(toBob);
		const offer = await bob.next("offer");
		await bob.ack(early.id, offer.attempt, "held", "waiting");
		expect(await alice.next("receipt", r => r.id === early.id)).toMatchObject({ state: "held", reason: "waiting" });
		expect((await latest(bob)).waiting).toBe(1);

		const late = await alice.say(toBob);
		const grant = await bob.accept(late.id, false);
		await bob.ack(late.id, grant.attempt, "held", "limit");
		expect(await alice.next("receipt", r => r.id === late.id)).toMatchObject({ state: "held", reason: "limit" });
		expect((await latest(bob)).waiting).toBe(2);

		bob.write({ t: "take_held", max_bytes: 64 * 1024 });
		expect((await bob.next("grant", g => g.delivery === late.id)).may_run).toBe(false);
		expect((await latest(bob)).waiting).toBe(0);
	});

	test("landed says what became of each message", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const bob = await mesh.open(await mesh.device("bob"));
		const read = await alice.say(toBob);
		const one = await bob.accept(read.id);
		expect((await latest(bob)).landed).toEqual([[read.id, "unknown"]]);
		await bob.ack(read.id, one.attempt, "recorded");
		expect((await latest(bob)).landed).toEqual([[read.id, "read"]]);
		const refused = await alice.say(toBob);
		const offer = await bob.next("offer");
		await bob.ack(refused.id, offer.attempt, "refused", "own_devices_only");
		expect((await latest(bob)).landed).toEqual([
			[refused.id, "refused"],
			[read.id, "read"],
		]);
	});
});

describe("answered by a side turn", () => {
	let alice: Peer;
	let bob: Peer;
	let id: string;
	let attempt: number;

	beforeEach(async () => {
		alice = await mesh.open(await mesh.device("alice"));
		bob = await mesh.open(await mesh.device("bob"));
		id = (await alice.say(toBob)).id;
		attempt = (await bob.accept(id)).attempt;
		await bob.ack(id, attempt, "side_answered");
	});

	test("stays open across a restart of the machine and ends as answered once it entered", async () => {
		expect(await alice.stateOf(id)).toBe("granted");
		expect((await latest(bob)).landed).toEqual([[id, "answered"]]);
		await bob.close();
		const again = await mesh.reopen(bob, { instance: crypto.randomUUID() });
		expect(again.welcome.open).toEqual([{ delivery: id, attempt }]);
		expect(await again.drain("offer")).toEqual([]);
		await again.ack(id, attempt, "recorded");
		expect(await alice.stateOf(id)).toBe("answered");
	});

	test("a conversation that reports it again holds it again", async () => {
		await bob.close();
		expect(await alice.stateOf(id)).toBe("unsure");
		const again = await mesh.open(bob.device);
		await again.ack(id, attempt, "side_answered");
		expect(await alice.stateOf(id)).toBe("granted");
	});

	test("is never offered again: given back, it waits for the person", async () => {
		await bob.ack(id, attempt, "released");
		expect(await alice.stateOf(id)).toBe("held");
		expect(await bob.drain("offer")).toEqual([]);
		bob.write({ t: "take_held", max_bytes: 64 * 1024 });
		const grant = await bob.next("grant");
		await bob.ack(id, grant.attempt, "recorded");
		expect(await alice.stateOf(id)).toBe("answered");
	});

	test("never entering ends it as answered, not as unconfirmed", async () => {
		mesh.advance(MESSAGE_TTL_MS + SETTLE_MS + HOUR);
		expect(await alice.stateOf(id)).toBe("answered");
	});
});

describe("what anyone can write into the log", () => {
	test("is one line of each kind a minute, then a count", async () => {
		await mesh.relay.stop();
		mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time, log: line => log.push(line) });
		log.length = 0;
		for (let i = 0; i < 30; i++) {
			const client = await mesh.connect();
			client.raw(i % 2 ? "{" : JSON.stringify({ t: "hi", proto: PROTO, nonce: newNonce(), code: crypto.randomUUID() }));
			await client.closed;
		}
		// Ten failed codes are refused as such, the rest of the fifteen as too many.
		expect(log.map(line => line.replace(/ from \S+?(?=:| |$)/, ""))).toEqual(["refused a connection: unauthorized", "a bad frame: json", "refused a connection: rate_limited"]);
		mesh.advance(MINUTE);
		expect(log.slice(3).map(line => line.split(" in the minute")[0])).toEqual(["9 more (refused: unauthorized)", "14 more (bad frame)", "4 more (refused: rate_limited)"]);
	});
});

describe("a database that was tampered with", () => {
	const forget = "CREATE TRIGGER forget AFTER UPDATE OF revoked_at ON devices BEGIN UPDATE devices SET revoked_at = NULL WHERE id = new.id; END";
	const tamper = (file: string, sql: string) => {
		const db = new Database(file);
		db.run(sql);
		db.close();
	};

	test("is not restored, and nothing is written", async () => {
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		const good = readFileSync(file);
		const into = join(mesh.dir, "restored");
		for (const [sql, said] of [
			[forget, "is not a backup"],
			["CREATE VIEW extra AS SELECT 1", "is not a backup"],
			["CREATE TABLE extra(a)", "is not a backup"],
			["DROP INDEX devices_active_name", "is not a backup"],
			["PRAGMA user_version = 999", "from a newer relay"],
			["UPDATE backup_files SET content = 'nonsense' WHERE name = 'revoked.json'", "is damaged"],
		]) {
			writeFileSync(file, good);
			tamper(file, sql);
			expect(() => restoreBackup(into, file)).toThrow(said);
			expect(existsSync(into)).toBe(false);
		}
		writeFileSync(file, good);
		mkdirSync(into);
		writeFileSync(join(into, "revoked.json"), "{");
		expect(() => restoreBackup(into, file)).toThrow("revoked.json is damaged");
		expect(readdirSync(into)).toEqual(["revoked.json"]);
	});

	test("cannot report a removal it did not record, and the device stays out", async () => {
		const laptop = await mesh.device("alice");
		tamper(join(mesh.dir, "relay.db"), forget);
		const reply = await mesh.request({ cmd: "revoke", member: "alice", device: "laptop" });
		expect(reply).toMatchObject({ ok: false, error: expect.stringContaining("did not record the removal of laptop") });
		await expect(mesh.open(laptop)).rejects.toThrow("removed");
	});
});

describe("the operator's view", () => {
	test("status says who is online, the log and audit say what happened, without message text", async () => {
		await mesh.relay.stop();
		mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time, log: line => log.push(line) });
		const laptop = await mesh.device("alice");
		const alice = await mesh.open(laptop);
		await alice.say({ ...toBob, body: "the password is hunter2" });
		await alice.say({ to: "dave@web-app", project: "web-app", body: "hunter2 again" });
		const status = (await mesh.admin({ cmd: "status" })).status;
		expect(status?.members[0].devices[0].online).toEqual([alice.address]);
		await mesh.admin({ cmd: "revoke", member: "alice", device: "laptop" });
		const audit = (await mesh.admin({ cmd: "audit" })).message;
		expect(audit).toContain("alice's laptop  enroll");
		expect(audit).toContain("revoke  alice's laptop");
		const text = log.join("\n");
		for (const line of ["alice's laptop joined", `${alice.address} connected`, "was refused (not_found)", "removed alice's laptop"]) expect(text).toContain(line);
		expect(`${text}\n${audit}`).not.toContain("hunter2");
	});

	test("a removed project is gone, and its undelivered messages are refused", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const sent = await alice.say(toBob);
		await mesh.admin({ cmd: "project-remove", name: "web-app" });
		expect(await alice.next("receipt", r => r.id === sent.id)).toMatchObject({ state: "refused", reason: "not_member" });
		expect((await mesh.admin({ cmd: "status" })).status?.projects.map(p => p.name)).toEqual(["api", "secret"]);
		expect((await alice.say(toBob)).error).toBe("not_found");
	});

	test("devices cannot be called what omp means something else by", () => {
		expect([toName("main"), toName("All"), toName("main-pc")]).toEqual([undefined, undefined, "main-pc"]);
	});
});

describe("an unknown name", () => {
	test("is not offered for creation by a command that removes or changes", async () => {
		const commands: AdminCommand[] = [
			{ cmd: "project-remove", name: "web-ap" },
			{ cmd: "project-remove-remote", name: "web-ap", remote: "https://github.com/acme/web-app" },
			{ cmd: "project-hide", name: "web-ap", hidden: true },
			{ cmd: "member-remove", name: "alice", projects: ["web-ap"] },
			{ cmd: "member-remove", name: "allice", projects: [] },
			{ cmd: "revoke", member: "allice", device: "laptop" },
		];
		for (const command of commands) {
			const reply = await mesh.request(command);
			expect(reply).toMatchObject({ ok: false, error: expect.stringContaining("there is no ") });
			expect(JSON.stringify(reply)).not.toContain("add");
		}
	});
});

describe("serving", () => {
	test("once it says so, a command works; a port that is taken leaves nothing behind", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mesh-serve-"));
		const main = join(import.meta.dir, "../src/main.ts");
		const env = { PATH: process.env.PATH ?? "", HOME: dir };
		const taken = new URL(mesh.relay.url).port;
		try {
			await expect(startRelay({ dir, host: "127.0.0.1", port: Number(taken) })).rejects.toThrow();
			expect(existsSync(join(dir, "admin.sock"))).toBe(false);
			const child = Bun.spawn([process.execPath, main, "serve", "--host", "127.0.0.1", "--port", "0", "--dir", dir], { stdout: "pipe", stderr: "inherit", env });
			try {
				const reader = child.stdout.getReader();
				let text = "";
				while (!/serving ws:\S+\n/.test(text)) {
					const { value, done } = await reader.read();
					if (done) throw new Error("relay exited");
					text += new TextDecoder().decode(value);
				}
				const command = Bun.spawn([process.execPath, main, "project", "add", "web-app", "https://github.com/acme/web-app", "--dir", dir], { stdout: "ignore", stderr: "inherit", env });
				expect(await command.exited).toBe(0);
				child.kill("SIGTERM");
				expect(await child.exited).toBe(0);
			} finally {
				child.kill("SIGKILL");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("command line", () => {
	const run = async (...args: string[]) => {
		const main = join(import.meta.dir, "../src/main.ts");
		const child = Bun.spawn([process.execPath, main, ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: mesh.dir } });
		const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { out, err, code };
	};

	test("has help and a version, and says what is wrong with a command", async () => {
		const help = await run("--help");
		expect(help.code).toBe(0);
		expect(help.out).toContain(join(mesh.dir, ".local", "share", "omp-mesh-relay"));
		expect((await run("--version")).out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
		expect((await run("revoke", "--help")).out).toContain("revoke <member> <device>");
		expect((await run("help")).out).toBe(help.out);
		expect((await run("help", "project", "remove")).out).toBe((await run("project", "remove", "--help")).out);
		for (const [args, said] of [
			[["serve", "--host", "127.0.0.1", "--port", "abc"], "--port must be a number"],
			[["member", "add"], "needs <name>"],
			[["revoke", "alice"], "needs <member> <device>"],
			[["status", "--port", "1"], "does not take --port"],
			[["frobnicate"], "there is no command `frobnicate`"],
			[["serve", "--host", "127.0.0.1", "--port", "0", "--tls-cert", "/nonexistent", "--tls-key", "/nonexistent"], "cannot read --tls-cert /nonexistent: no such file"],
		] as const) {
			const result = await run(...args);
			expect(result.code).toBe(1);
			expect(result.err).toContain(said);
		}
	}, 30_000);

	test("can create a member without grants and add direct project access separately", async () => {
		const relay = (...args: string[]) => run("--dir", mesh.dir, ...args);
		const created = await relay("member", "add", "dave");
		expect(created).toMatchObject({ code: 0, out: expect.stringContaining("no project access") });
		expect((await relay("member", "list")).out).toMatch(/^  dave  projects: none  devices: none$/m);

		expect((await relay("member", "add", "dave", "--project", "web-app", "--project", "api")).code).toBe(0);
		const unchanged = await relay("member", "add", "dave");
		expect(unchanged).toMatchObject({ code: 0, out: expect.stringContaining("already a member") });
		expect((await relay("member", "list")).out).toMatch(/^  dave  projects: api, web-app  devices: none$/m);
	});
});
