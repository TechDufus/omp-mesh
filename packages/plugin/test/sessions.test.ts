import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type SessionRecord, Sessions } from "../src/sessions";
import { createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

test("keeps records privately and forgets them on request", () => {
	const file = path.join(world.dir, "one/sessions.json");
	const record: SessionRecord = { relay: "r1", held: { kind: "repository", what: "github.com/carol/secret" } };
	new Sessions(file).set("../a/b", record);
	const sessions = new Sessions(file);
	expect(sessions.get("../a/b")).toEqual(record);
	expect(sessions.get("other")).toBeUndefined();
	const dir = `${file}.d`;
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	const [name] = readdirSync(dir);
	expect(statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
	sessions.forget("../a/b");
	sessions.forget("never");
	expect(sessions.get("../a/b")).toBeUndefined();
});

test("a local write outside the project closes shared mail even across a concurrent session save", () => {
	const file = path.join(world.dir, "scope/sessions.json");
	const recipient = new Sessions(file);
	const record = { relay: "r1", peerDevice: Bun.randomUUIDv7(), peerProjects: ["web"] };
	recipient.set("recipient", record);
	new Sessions(file).restrict("recipient");
	recipient.set("recipient", { ...record, peerProject: "web" });
	expect(recipient.get("recipient")).toEqual({ ...record, peerProject: "web", peerProjects: [] });
});

test("a hold of an older version stays, though there is no such kind any more", () => {
	const file = path.join(world.dir, "older/sessions.json");
	const sessions = new Sessions(file);
	sessions.set("s", { relay: "r1" });
	writeFileSync(path.join(`${file}.d`, "s.json"), '{"relay":"r1","held":{"kind":"file","what":"/home/alice/.omp/agent"},"updated":1}\n');
	expect(sessions.get("s")).toEqual({ relay: "r1", held: { kind: "unknown", what: "/home/alice/.omp/agent" } });
});

test.each(["not json", '{"relay":5}', '{"relay":"r","held":{"kind":"nope","what":"x"}}', '{"relay":null,"repos":[1]}', ""])("a record that cannot be read (%p) holds and connects nowhere", text => {
	const file = path.join(world.dir, "bad/sessions.json");
	const sessions = new Sessions(file);
	sessions.set("s", { relay: "r1" });
	writeFileSync(path.join(`${file}.d`, "s.json"), text);
	expect(sessions.get("s")).toMatchObject({ relay: null, held: { kind: "unknown" } });
});

test("two processes writing at once lose nothing", async () => {
	const file = path.join(world.dir, "two/sessions.json");
	const source = path.resolve(import.meta.dir, "../src/sessions.ts");
	const writer = (prefix: string) =>
		Bun.spawn([process.execPath, "-e", `import { Sessions } from ${JSON.stringify(source)}; const s = new Sessions(${JSON.stringify(file)}); for (let i = 0; i < 100; i++) { s.set("${prefix}" + i, { relay: "${prefix}" }); s.set("shared", { relay: "${prefix}" }) }`], {
			env: { PATH: process.env.PATH ?? "", HOME: world.home },
		});
	const codes = await Promise.all([writer("a").exited, writer("b").exited]);
	expect(codes).toEqual([0, 0]);
	const sessions = new Sessions(file);
	for (let i = 0; i < 100; i++) {
		expect(sessions.get(`a${i}`)).toEqual({ relay: "a" });
		expect(sessions.get(`b${i}`)).toEqual({ relay: "b" });
	}
	expect(["a", "b"]).toContain(sessions.get("shared")?.relay as string);
});
