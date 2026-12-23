/** What somebody on the internet meets who has not signed in, and how a signed-in browser is let go again. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ApiError } from "@omp-mesh/api";
import { startGithub } from "../src/seed-github";
import { startRelay } from "../src/server";
import { Browser } from "./browser";
import { Mesh } from "./harness";

let mesh: Mesh;
let base: string;

beforeEach(async () => {
	mesh = await Mesh.team();
	base = mesh.relay.url.replace(/^ws/, "http");
});
afterEach(() => mesh.stop());

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers, redirect: "manual" });
const status = async (path: string, headers?: Record<string, string>) => (await get(path, headers)).status;

test("a stranger learns nothing of what is here", async () => {
	const health = await get("/healthz");
	expect(await health.text()).toBe("ok\n");
	expect(await (await get("/api/v1/session")).json()).toEqual({});
	for (const path of ["/relay.db", "/github.json", "/relay.key", "/admin", "/github/register?state=guess"]) {
		const response = await get(path);
		expect([path, response.status >= 300]).toEqual([path, true]);
		expect(await response.text()).not.toMatch(/alice|bob|web-app|acme/);
	}
});

test("answers carry the headers that keep a browser careful; HSTS only where the public address is https", async () => {
	for (const path of ["/", "/api/v1/session", "/nowhere"]) {
		const { headers } = await get(path);
		expect(headers.get("content-security-policy")).toContain("require-trusted-types-for 'script'");
		expect(headers.get("content-security-policy")).toContain("form-action 'self'");
		expect(headers.get("permissions-policy")).toContain("camera=()");
		// Passkeys, for this origin only.
		expect(headers.get("permissions-policy")).toContain("publickey-credentials-get=(self)");
		expect(headers.get("strict-transport-security")).toBeNull();
	}
	expect((await get("/api/v1/session")).headers.get("cache-control")).toBe("no-store");
	await mesh.relay.stop();
	mesh.relay = await startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0, now: () => mesh.time, behindProxy: true, publicUrl: "https://mesh.example.org" });
	base = mesh.relay.url.replace(/^ws/, "http");
	const proxied = await get("/", { host: "mesh.example.org", "x-forwarded-for": "203.0.113.7" });
	expect(proxied.headers.get("strict-transport-security")).toStartWith("max-age=");
});

test("only the page that hands the app to GitHub may post there", async () => {
	const github = startGithub({ now: () => mesh.time });
	try {
		await mesh.relay.stop();
		mesh.githubUrl = github.url;
		await mesh.boot();
		const owner = await new Browser(mesh).console("alice");
		const { url } = await owner.call("github.setup", { who: "invited" });
		const register = await owner.fetch(url);
		expect(register.headers.get("content-security-policy")).toContain(`form-action ${github.url};`);
		// Once, and only in the browser that asked for it.
		expect((await new Browser(mesh).fetch(url)).headers.get("content-security-policy")).toContain("form-action 'self'");
		for (const response of [await owner.fetch("/"), await owner.fetch("/github/installed")]) {
			expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
		}
	} finally {
		github.stop();
	}
});

describe("a flood of strangers", () => {
	test("is turned away, while signed-in people and connected machines go on", async () => {
		const owner = await new Browser(mesh).console("alice");
		const alice = await mesh.open(await mesh.device("alice"));
		let answered = 0;
		while (answered <= 300 && (await status("/api/v1/session")) === 200) answered++;
		// Opening the console was one of them: nobody had signed in yet.
		expect(answered).toBe(299);
		expect(await status("/")).toBe(429);
		// A cookie that stands for no session buys nothing.
		expect(await status("/", { cookie: `mesh_session=${"x".repeat(43)}` })).toBe(429);

		expect((await owner.fetch("/")).status).toBe(200);
		expect((await owner.call("me.get", {})).name).toBe("alice");
		await alice.sync();
		await mesh.open(await mesh.device("bob"));

		mesh.time += 60_000;
		expect(await status("/api/v1/session")).toBe(200);
	});

	test("cannot keep starting sign-ins", async () => {
		const browser = new Browser(mesh);
		const start = () => browser.call("session.github", {}).catch(error => (error as ApiError).status);
		// Not set up, so each is refused; the number that may be asked for is the same.
		for (let i = 0; i < 20; i++) expect(await start()).toBe(409);
		expect(await start()).toBe(429);
	});

	test("cannot hold more than so many connections that have not said who they are", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		await Promise.all(Array.from({ length: 512 }, () => mesh.connect()));
		const refused = Promise.withResolvers<boolean>();
		const extra = new WebSocket(`${mesh.relay.url}/v1/connect`);
		extra.onopen = () => refused.resolve(false);
		extra.onclose = () => refused.resolve(true);
		expect(await refused.promise).toBe(true);
		await alice.sync();
	});

	test("cannot grow the audit log as fast as it can ask", async () => {
		const refused = () =>
			fetch(`${base}/api/v1/session`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ token: "x".repeat(43) }) });
		// Five minutes of as many guesses as one address is allowed.
		for (let minute = 0; minute < 5; minute++) {
			for (let i = 0; i < 12; i++) await refused();
			mesh.time += 60_000;
		}
		const owner = await new Browser(mesh).console("alice");
		const entries = (await owner.call("audit.list", { limit: 500 })).items.filter(entry => entry.result === "refused");
		expect(entries.length).toBeLessThanOrEqual(31);
	});
});

describe("signed-in browsers", () => {
	const ended = async (browser: Browser) => browser.call("me.get", {}).then(() => false, error => (error as ApiError).status === 401);

	test("are listed, and each, all others, or everybody's can be ended at once", async () => {
		const here = await new Browser(mesh).console("alice");
		const there = new Browser(mesh);
		there.userAgent = "curl/8";
		await there.console("alice");
		const third = await new Browser(mesh).console("alice");
		await mesh.admin({ cmd: "member-role", name: "bob", role: "owner" });
		const bob = await new Browser(mesh).console("bob");
		const listed = (await here.call("me.sessions", {})).items;
		expect(listed.map(each => each.browser).sort()).toEqual(["Firefox", "Firefox", "Other"]);
		expect(listed.filter(each => each.current)).toHaveLength(1);

		const other = listed.find(each => each.browser === "Other")?.id ?? "";
		// Somebody else's is like one that does not exist.
		await expect(bob.call("me.endSession", { session: other })).rejects.toMatchObject({ status: 404 });
		await here.call("me.endSession", { session: other });
		expect([await ended(there), await ended(third), await ended(here)]).toEqual([true, false, false]);

		await here.call("me.endOtherSessions", {});
		expect([await ended(third), await ended(here), await ended(bob)]).toEqual([true, false, false]);

		await here.call("sessions.endAll", {});
		expect([await ended(bob), await ended(here)]).toEqual([true, false]);
	});
});
