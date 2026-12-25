import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { decide, inheritedRecord, type RelayScope } from "../src/binding";
import { Sessions } from "../src/sessions";
import { createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

const acme: RelayScope = { key: "acme", label: "Acme", owners: ["github.com/Acme"], repos: { "github.com/acme/web": ["web", "site"], "github.com/acme/api": ["api"] } };
const home: RelayScope = { key: "home", label: "Home", owners: ["github.com/alice"], repos: { "github.com/alice/blog": ["blog"] } };

async function run(cwd: string, options: { relays?: RelayScope[]; open?: string[]; approved?: string[]; env?: { profile?: string; daemonDir?: string } } = {}) {
	const { publicRepos, asked } = world.publics(...(options.open ?? []));
	const decision = await decide({ cwd, relays: options.relays ?? [acme, home], publicRepos, approved: relay => options.approved?.includes(relay) ?? false, env: options.env ?? {} });
	return { decision, asked };
}

describe("decide", () => {
	test("connects a checkout of one relay, whatever the case of its remote, with every matching project", async () => {
		const root = world.repo("own", { origin: "git@github.com:ACME/Web.git", mirror: "https://github.com/acme/api" });
		const { decision, asked } = await run(root);
		expect(decision).toMatchObject({ relay: "acme", projects: ["web", "site", "api"] });
		expect(asked).toEqual([]);
	});

	test("connects a public fork and asks about a private one until approved", async () => {
		const root = world.repo("fork", { origin: "https://github.com/carol/web", upstream: "https://github.com/acme/web" });
		expect((await run(root, { open: ["github.com/carol/web"] })).decision).toMatchObject({ relay: "acme" });
		const { decision } = await run(root);
		expect(decision).toMatchObject({ relay: null, ask: { relays: [acme] } });
		expect(decision.relay === null && decision.ask?.why).toContain("github.com/carol/web");
		expect((await run(root, { approved: ["acme"] })).decision).toMatchObject({ relay: "acme" });
	});

	test("asks when two relays claim the remotes", async () => {
		const root = world.repo("both", { origin: "https://github.com/acme/web", other: "https://github.com/alice/blog" });
		expect((await run(root, { open: ["github.com/alice/blog"] })).decision).toMatchObject({ relay: null, ask: { relays: [acme, home] } });
		expect((await run(root, { approved: ["home"] })).decision).toMatchObject({ relay: "home", projects: ["blog"] });
	});

	test("asks by naming the push address when that is what reaches elsewhere", async () => {
		const why = async (name: string, push: string) => {
			const root = world.repo(name, { origin: "https://github.com/acme/web" });
			world.git(root, "remote", "set-url", "--push", "origin", push);
			const { decision } = await run(root);
			return decision.relay === null ? decision.ask?.why : undefined;
		};
		expect(await why("push-folder", "/srv/backup")).toContain("it pushes to an address that names no repository");
		expect(await why("push-foreign", "https://github.com/carol/web")).toBe("it pushes to github.com/carol/web, which is neither a repository of Acme nor verified public");
	});

	test("asks when the configuration cannot be judged", async () => {
		const root = world.repo("unclear", { origin: "https://github.com/acme/web", backup: "/srv/backup" });
		expect((await run(root)).decision).toMatchObject({ relay: null, ask: { relays: [acme] } });
	});

	test("says nothing and asks no host about a repository no relay has", async () => {
		const root = world.repo("stranger", { origin: "https://github.com/carol/secret" });
		const { decision, asked } = await run(root);
		expect(decision).toEqual({ relay: null });
		expect(asked).toEqual([]);
	});

	test("a repository the relay does not list does not connect, though its owner was accepted", async () => {
		const root = world.repo("unlisted", { origin: "https://github.com/acme/legal" });
		expect((await run(root)).decision).toEqual({ relay: null });
		const beside = world.repo("unlisted-beside", { origin: "https://github.com/acme/web", legal: "https://github.com/acme/legal" });
		expect((await run(beside)).decision).toMatchObject({ relay: null, ask: { relays: [acme] } });
	});

	test("an owner that was not accepted does not count", async () => {
		const root = world.repo("unaccepted", { origin: "https://github.com/acme/web" });
		expect((await run(root, { relays: [{ ...acme, owners: [] }] })).decision).toEqual({ relay: null });
	});

	test("a pinned relay is invisible from another profile or daemon directory", async () => {
		const root = world.repo("pinned", { origin: "https://github.com/acme/web" });
		const relays = [{ ...acme, profile: "work", daemonDir: "/run/work" }];
		expect((await run(root, { relays })).decision).toEqual({ relay: null });
		expect((await run(root, { relays, env: { profile: "work" } })).decision).toEqual({ relay: null });
		expect((await run(root, { relays, env: { profile: "work", daemonDir: "/run/work" } })).decision).toMatchObject({ relay: "acme" });
	});
});

describe("inheritedRecord", () => {
	const sessions = () => new Sessions(path.join(world.dir, "inherit/sessions.json"));
	const held = { kind: "repository" as const, what: "github.com/carol/secret" };

	test("a child takes its parent's binding and hold, by id or by session file", () => {
		sessions().set("parent-1", { relay: "acme", held });
		const file = world.file("files/2026_x.jsonl", `${JSON.stringify({ type: "title", title: "t" })}\n${JSON.stringify({ type: "session", id: "parent-1" })}\n`);
		for (const parentSession of ["parent-1", file]) expect(inheritedRecord({ sessionId: "child", parentSession, sessions: sessions(), hasHistory: true })).toEqual({ relay: "acme", held });
	});

	test("an unknown parent or unrecorded history means no mesh; only a fresh conversation is decided", () => {
		const input = { sessionId: "new", sessions: sessions() };
		expect(inheritedRecord({ ...input, parentSession: "/gone/parent.jsonl", hasHistory: false })).toEqual({ relay: null });
		expect(inheritedRecord({ ...input, hasHistory: true })).toEqual({ relay: null });
		expect(inheritedRecord({ ...input, hasHistory: false })).toBeUndefined();
	});

	test("an older copy of the record does not lose a hold", () => {
		sessions().set("rewound", { relay: "acme", held });
		expect(inheritedRecord({ sessionId: "rewound", own: { relay: "acme" }, sessions: sessions(), hasHistory: true })).toEqual({ relay: "acme", held });
	});
});
