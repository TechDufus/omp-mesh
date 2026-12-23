/** How a browser gets in: the one-time link, the session cookie, and which sites may ask. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startRelay } from "../src/server";
import { Mesh } from "./harness";

let mesh: Mesh;
let base: string;

beforeEach(async () => {
	mesh = await Mesh.team();
	base = mesh.relay.url.replace(/^ws/, "http");
});
afterEach(() => mesh.stop());

const link = async (name?: string) => (await mesh.admin({ cmd: "console", name })).message ?? "";

function open(token: string, headers: Record<string, string> = { origin: base }) {
	return fetch(`${base}/api/v1/session`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ token }) });
}

const cookieOf = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? "";
const me = (cookie: string) => fetch(`${base}/api/v1/me`, { headers: { cookie } });

describe("the link of `console`", () => {
	test("makes the first owner only when told who, and names this machine", async () => {
		await expect(mesh.admin({ cmd: "console" })).rejects.toThrow("there is no owner yet");
		expect(await link("alice")).toStartWith(`${base}/#link=`);
		expect((await mesh.admin({ cmd: "status" })).status?.members[0]).toMatchObject({ name: "alice", role: "owner" });
		// Later without a name; and never for somebody who is not an owner.
		expect(await link()).toStartWith(`${base}/#link=`);
		await expect(mesh.admin({ cmd: "console", name: "bob" })).rejects.toThrow("bob is not an owner");
	});

	test("opens one session, within a minute", async () => {
		const token = (await link("olga")).split("=")[1];
		const first = await open(token);
		expect(first.status).toBe(200);
		expect(first.headers.get("set-cookie")).toMatch(/^mesh_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/);
		expect(await (await me(cookieOf(first))).json()).toMatchObject({ name: "olga", role: "owner" });
		expect((await open(token)).status).toBe(401);

		const late = (await link()).split("=")[1];
		mesh.time += 60_000;
		expect((await open(late)).status).toBe(401);
	});

	test("is not opened by another site, nor without saying which site asks", async () => {
		const token = (await link("olga")).split("=")[1];
		for (const headers of [{}, { origin: "https://evil.example.org" }, { origin: "http://127.0.0.1:1" }] as Record<string, string>[]) {
			const refused = await open(token, headers);
			expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([403, "wrong_origin"]);
		}
		// Refused before the link was looked at, so it still works.
		expect((await open(token)).status).toBe(200);
	});

	test("a session's changes need the console's own origin, and it ends idle, after a week or on signing out", async () => {
		const cookie = cookieOf(await open((await link("olga")).split("=")[1]));
		const close = (origin: string) => fetch(`${base}/api/v1/session`, { method: "DELETE", headers: { cookie, origin } });
		expect((await close("https://evil.example.org")).status).toBe(403);
		mesh.time += 11 * 3_600_000;
		expect((await me(cookie)).status).toBe(200);
		mesh.time += 12 * 3_600_000;
		expect((await me(cookie)).status).toBe(401);

		const second = cookieOf(await open((await link()).split("=")[1]));
		expect((await fetch(`${base}/api/v1/session`, { method: "DELETE", headers: { cookie: second, origin: base } })).status).toBe(200);
		expect((await me(second)).status).toBe(401);
	});

	test("giving rights needs a sign-in younger than 15 minutes; taking them never does", async () => {
		const cookie = cookieOf(await open((await link("olga")).split("=")[1]));
		const send = (method: string, path: string, body?: object) =>
			fetch(`${base}/api/v1${path}`, { method, headers: { cookie, origin: base, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) });
		mesh.time += 15 * 60_000;
		const made = await send("POST", "/keys", { name: "late", scopes: ["people:read"] });
		expect([made.status, ((await made.json()) as { code: string }).code]).toEqual([403, "fresh_sign_in"]);
		const people = (await (await send("GET", "/people")).json()) as { items: { id: string; name: string }[] };
		const projects = (await (await send("GET", "/projects")).json()) as { items: { id: string; name: string; version: number }[] };
		const webApp = projects.items.find(p => p.name === "web-app");
		const path = `/projects/${webApp?.id}/people/${people.items.find(p => p.name === "alice")?.id}`;
		const removed = await fetch(`${base}/api/v1${path}`, { method: "DELETE", headers: { cookie, origin: base, "if-match": `"${webApp?.version}"` } });
		expect(removed.status).toBe(200);
		expect((await send("PUT", path)).status).toBe(403);
	});
});

test("behind a proxy, the public address is the one a browser may ask from, with a __Host- cookie", async () => {
	await mesh.relay.stop();
	mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time, behindProxy: true, publicUrl: "https://mesh.example.org" });
	base = mesh.relay.url.replace(/^ws/, "http");
	const printed = await link("olga");
	// The link names the public address: this machine's own is not reachable past the proxy.
	expect(printed).toStartWith("https://mesh.example.org/#link=");
	const proxied = { host: "mesh.example.org", "x-forwarded-for": "203.0.113.7" };
	const opened = await open(printed.split("=")[1], { origin: "https://mesh.example.org", ...proxied });
	expect(opened.headers.get("set-cookie")).toMatch(/^__Host-mesh_session=[\w-]{43}; .*; Secure$/);
	const cookie = cookieOf(opened);
	expect((await fetch(`${base}/api/v1/me`, { headers: { cookie, ...proxied } })).status).toBe(200);
	// A cookie anyone on a sibling name could set does not count on the public address.
	const plain = cookie.replace("__Host-", "");
	expect((await fetch(`${base}/api/v1/me`, { headers: { cookie: plain, ...proxied } })).status).toBe(401);

	// A proxy that passes its own address as `Host`, or does not say whom it saw, gets nothing and no cookie.
	const misconfigured: Record<string, string>[] = [{ "x-forwarded-for": "203.0.113.7" }, { host: "mesh.example.org" }, {}];
	for (const headers of misconfigured) {
		for (const path of ["/", "/api/v1/me", "/github/callback?state=x&code=y"]) {
			const refused = await fetch(`${base}${path}`, { headers: { cookie, ...headers } });
			expect([path, refused.status, refused.headers.get("set-cookie")]).toEqual([path, 421, null]);
		}
	}
	expect((await fetch(`${base}/healthz`)).status).toBe(200);
	const health = (await (await fetch(`${base}/api/v1/health`, { headers: { cookie, ...proxied } })).json()) as { proxy?: { refused: number; problem: string } };
	expect(health.proxy).toMatchObject({ refused: 9, problem: expect.stringContaining("not mesh.example.org") });
});

test("an https proxy in front without `--behind-proxy` still gets the cookie only https sends", async () => {
	await mesh.relay.stop();
	mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time, publicUrl: "https://mesh.example.org" });
	base = mesh.relay.url.replace(/^ws/, "http");
	// The proxy rewrote `Host` to the upstream's address, as some do by themselves.
	const opened = await open((await link("olga")).split("=")[1], { origin: "https://mesh.example.org", "x-forwarded-for": "203.0.113.7" });
	expect(opened.headers.get("set-cookie")).toMatch(/^__Host-mesh_session=.*; Secure$/);
});

test("a page showing one person acts for nobody else, whoever signed in since", async () => {
	await link("olga");
	await mesh.admin({ cmd: "member-role", name: "alice", role: "owner" });
	const cookie = cookieOf(await open((await link("olga")).split("=")[1]));
	const person = ((await (await me(cookie)).json()) as { id: string }).id;
	const code = (shown: string) =>
		fetch(`${base}/api/v1/me/codes`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json", "idempotency-key": crypto.randomUUID(), "x-mesh-person": shown }, body: "{}" });
	expect((await code(person)).status).toBe(200);

	// Another tab signed out and signed in as alice: the cookie is now hers, the page still shows olga.
	const hers = cookieOf(await open((await link("alice")).split("=")[1]));
	for (const response of [
		await fetch(`${base}/api/v1/me`, { headers: { cookie: hers, "x-mesh-person": person } }),
		await fetch(`${base}/api/v1/me/codes`, { method: "POST", headers: { cookie: hers, origin: base, "content-type": "application/json", "idempotency-key": crypto.randomUUID(), "x-mesh-person": person }, body: "{}" }),
	]) {
		expect([response.status, ((await response.json()) as { code: string }).code]).toEqual([409, "other_person"]);
	}
	const entries = ((await (await fetch(`${base}/api/v1/audit`, { headers: { cookie } })).json()) as { items: { action: string; actor: string }[] }).items;
	expect(entries.filter(entry => entry.action === "me.createCode").map(entry => entry.actor)).toEqual(["olga"]);
});

test("a CSV cell that a spreadsheet would run as a formula is written as text", async () => {
	const cookie = cookieOf(await open((await link("olga")).split("=")[1]));
	// The rules of names refuse such a one; the export does not rely on them.
	const db = new Database(join(mesh.dir, "relay.db"));
	db.run(`UPDATE members SET name = '=HYPERLINK("x")' WHERE name = 'bob'`);
	db.close();
	const table = await (await fetch(`${base}/api/v1/metrics/people?format=csv`, { headers: { cookie } })).text();
	expect(table).toContain(`,"'=HYPERLINK(""x"")",`);
});

test("signing out is not refused by the limit on requests", async () => {
	const cookie = cookieOf(await open((await link("olga")).split("=")[1]));
	let status = 200;
	for (let i = 0; i < 700 && status === 200; i++) status = (await me(cookie)).status;
	expect(status).toBe(429);
	expect((await fetch(`${base}/api/v1/session`, { method: "DELETE", headers: { cookie, origin: base } })).status).toBe(200);
	expect((await me(cookie)).status).toBe(401);
});

test("the page and the API forbid framing and inline script", async () => {
	for (const path of ["/", "/api/v1/me"]) {
		const response = await fetch(`${base}${path}`);
		const policy = response.headers.get("content-security-policy") ?? "";
		expect(policy).toContain("default-src 'self'");
		expect(policy).toContain("frame-ancestors 'none'");
		expect(policy).not.toContain("unsafe");
	}
	expect((await fetch(`${base}/`)).headers.get("content-type")).toStartWith("text/html");
	expect((await fetch(`${base}/relay.db`)).status).toBe(404);
});
