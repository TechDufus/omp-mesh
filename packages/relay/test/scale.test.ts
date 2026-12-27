/** A generated company of the size the relay aims for: 1,000 people, 500 projects, 2,000 conversations. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Mesh } from "./harness";

function generate(path: string, now: number): void {
	const db = new Database(path);
	const id = () => crypto.randomUUID();
	const people = Array.from({ length: 1000 }, id);
	const projects = Array.from({ length: 500 }, id);
	db.transaction(() => {
		for (const [i, person] of people.entries()) db.query("INSERT INTO members(id, name, created_at) VALUES(?, ?, 1)").run(person, `p-${i}`);
		for (const [i, project] of projects.entries()) {
			db.query("INSERT INTO projects(id, name, hidden, created_at) VALUES(?, ?, 1, 1)").run(project, `proj-${i}`);
			db.query("INSERT INTO project_remotes(project_id, repo) VALUES(?, ?)").run(project, `github.com/acme/repo-${i}`);
		}
		for (const [i, person] of people.entries()) for (let k = 0; k < 5; k++) db.query("INSERT OR IGNORE INTO project_members(project_id, member_id) VALUES(?, ?)").run(projects[(i * 7 + k * 101) % 500], person);
		const message = db.query(
			`INSERT INTO envelopes(id, from_member, from_agent, from_device, from_address, from_project, on_project, kind, to_text, project, body, hops, sent_at, sig, fingerprint, accepted_at, expires_at)
			 VALUES(?, ?, ?, ?, 'p-1@m.1', 'proj-1', 1, 'message', 'p-2@proj-1', 'proj-1', ?, 0, 1, 's', 'f', ?, ?)`,
		);
		const delivery = db.query("INSERT INTO deliveries(envelope_id, from_member, from_agent, bytes, to_member, anyone, project_id, state, expires_at) VALUES(?, ?, ?, 4000, ?, 0, ?, 'recorded', ?)");
		const body = "x".repeat(4000);
		for (let i = 0; i < 2000; i++) {
			const person = people[i % 1000];
			const [device, agent] = [id(), id()];
			db.query("INSERT INTO devices(id, member_id, name, key, next_handle, created_at) VALUES(?, ?, ?, ?, 2, 1)").run(device, person, `m-${i}`, `k-${i}`);
			db.query("INSERT INTO agents(id, device_id, member_id, agent_key, handle, instance, online, opened_at, last_seen_at) VALUES(?, ?, ?, 'a', ?, 'i', 0, 1, 1)").run(agent, device, person, `m-${i}.1`);
			for (let n = 0; n < 10; n++) {
				const envelope = id();
				message.run(envelope, person, agent, device, body, now, now + 86_400_000);
				delivery.run(envelope, person, agent, people[(i + n) % 1000], projects[i % 500], now + 86_400_000);
			}
		}
	})();
	db.close();
}

test("messages go through while a backup of a big database is written, and a change of access takes well under a second", async () => {
	const mesh = await Mesh.team();
	try {
		generate(join(mesh.dir, "relay.db"), mesh.time);
		const alice = await mesh.open(await mesh.device("alice"));

		let written = false;
		const out = mkdtempSync(join(mesh.dir, "out-"));
		const file = join(out, "backup.db");
		const backup = mesh.admin({ cmd: "backup", file }).then(() => {
			written = true;
		});
		// Wait for work in the empty output folder, not the final name: that must appear only at the end.
		while (readdirSync(out).length === 0) {
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
		}
		expect(existsSync(file)).toBe(false);
		expect(await alice.say({ to: "bob@web-app", project: "web-app" })).toMatchObject({ state: "pending" });
		expect(written).toBe(false);
		await backup;
		expect(readdirSync(out)).toEqual(["backup.db"]);

		const started = performance.now();
		await mesh.admin({ cmd: "member-add", name: "alice", projects: ["proj-7"] });
		await alice.next("catalog", frame => frame.payload.includes("\"proj-7\""));
		expect(performance.now() - started).toBeLessThan(1000);
	} finally {
		await mesh.stop();
	}
}, 30_000);
