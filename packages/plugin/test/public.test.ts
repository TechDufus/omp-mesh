import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { PublicRepos } from "../src/public";
import { advertisement, createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

test("asks only the fixed hosts, over https, without redirects or credentials", async () => {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fake = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(input), init });
		return advertisement();
	}) as typeof fetch;
	const publics = new PublicRepos({ file: path.join(world.dir, "asked.json"), fetch: fake });
	expect(await publics.isPublic("git.example.org/acme/web")).toBe(false);
	expect(await publics.isPublic("github.com/acme/web?x=1")).toBe(false);
	expect(calls).toHaveLength(0);
	expect(await publics.isPublic("github.com/acme/web")).toBe(true);
	expect(calls[0].url).toBe("https://github.com/acme/web.git/info/refs?service=git-upload-pack");
	expect(calls[0].init).toMatchObject({ redirect: "manual", credentials: "omit" });
});

test.each([
	["a login page", () => new Response("<html>", { headers: { "content-type": "text/html" } })],
	["a redirect", () => new Response(null, { status: 301, headers: { location: "https://example.org" } })],
	["a lying content type", () => new Response("<html>", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } })],
	["a network error", () => Promise.reject(new Error("offline"))],
])("%s is not public", async (name, answer) => {
	const publics = new PublicRepos({ file: path.join(world.dir, `${name}.json`), fetch: (async () => answer()) as unknown as typeof fetch });
	expect(await publics.isPublic("github.com/acme/web")).toBe(false);
});

test("a host that could not be asked is no refusal, and is asked again after a minute", async () => {
	const file = path.join(world.dir, "unasked.json");
	let now = 1_000_000;
	let answer: () => Response | Promise<Response> = () => Promise.reject(new Error("offline"));
	const ask = () => new PublicRepos({ file, fetch: (async () => answer()) as unknown as typeof fetch, now: () => now }).verdict("github.com/acme/web");
	expect(await ask()).toBeUndefined();
	answer = () => new Response("", { status: 429 });
	expect(await ask()).toBeUndefined();
	now += 61_000;
	expect(await ask()).toBeUndefined();
	answer = () => new Response("", { status: 503 });
	now += 61_000;
	expect(await ask()).toBeUndefined();
	answer = () => new Response("", { status: 401 });
	expect(await ask()).toBeUndefined();
	now += 61_000;
	expect(await ask()).toBe(false);
});

test("remembers a public answer for a day and a failure for ten minutes, across instances", async () => {
	const file = path.join(world.dir, "cache.json");
	let now = 1_000_000;
	let calls = 0;
	let open = false;
	const fake = (async () => {
		calls++;
		return open ? advertisement() : new Response("", { status: 401 });
	}) as unknown as typeof fetch;
	const ask = () => new PublicRepos({ file, fetch: fake, now: () => now }).isPublic("github.com/acme/web");

	expect(await ask()).toBe(false);
	open = true;
	now += 9 * 60_000;
	expect(await ask()).toBe(false);
	now += 2 * 60_000;
	expect(await ask()).toBe(true);
	open = false;
	now += 23 * 3_600_000;
	expect(await ask()).toBe(true);
	now += 2 * 3_600_000;
	expect(await ask()).toBe(false);
	expect(calls).toBe(3);
});
