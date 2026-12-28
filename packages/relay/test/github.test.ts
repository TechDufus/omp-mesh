/** Sign-in with GitHub against the invented one: who gets in, who is refused, and who stays. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApiError, type Input, type Person } from "@omp-mesh/api";
import { CLOSE, DAY, HOUR, MINUTE } from "@omp-mesh/protocol";
import { type InventedGithub, startGithub } from "../src/seed-github";
import { restoreBackup } from "../src/store/backup";
import { Browser } from "./browser";
import { Mesh, type Peer } from "./harness";

let github: InventedGithub;
let mesh: Mesh;
/** Signed in with the command line's link; alice is the owner. */
let owner: Browser;

beforeEach(async () => {
	github = startGithub({ now: () => mesh.time });
	mesh = await Mesh.team(github.url);
	owner = await new Browser(mesh).console("alice");
});
afterEach(async () => {
	await mesh.stop();
	github.stop();
});

const people = async (): Promise<Person[]> => (await owner.call("people.list", {})).items;
const person = async (name: string): Promise<Person> => {
	const found = (await people()).find(each => each.name === name);
	if (!found) throw new Error(`no ${name}`);
	return found;
};
const projectId = async (name: string) => (await owner.call("projects.list", {})).items.find(each => each.name === name)?.id ?? "";
const me = async (browser: Browser) => (await browser.call("me.get", {})).name;
const id = () => crypto.randomUUID();
const inDays = (days: number) => new Date(mesh.time + days * DAY).toISOString().slice(0, 10);

/** Registers and installs the app, and links the owner's account. */
async function setUp(who: "both" | "organization" | "invited" = "both"): Promise<void> {
	expect(await owner.setUp(github, { who, organization: who === "invited" ? undefined : "acme" })).toBe(who === "invited" ? "/#/settings created" : "/#/settings installed");
	expect(await owner.github(github, "alice", await owner.call("me.linkGithub", {}))).toBe("/#/me linked");
}

/** A sign-in in a browser that has nothing yet. */
async function signIn(login: string): Promise<{ browser: Browser; at: string }> {
	const browser = new Browser(mesh);
	return { browser, at: await browser.signIn(github, login) };
}

/** Puts a backup back and starts again, on another port, which the app is told about. */
async function restore(file: string): Promise<void> {
	await mesh.relay.stop();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
	restoreBackup(mesh.dir, file);
	await mesh.boot();
	for (const app of github.apps.values()) app.callbacks.push(`${mesh.relay.url.replace(/^ws/, "http")}/github/callback`);
}

/** A machine of a person who may have come through GitHub. */
const machine = async (name: string): Promise<Peer> => mesh.open(await mesh.device(name), { projects: ["web-app"] });

describe("setting up from the browser", () => {
	test("registers an app that asks for nothing but to read members, installs it and links the owner", async () => {
		await setUp();
		const [app] = [...github.apps.values()];
		expect(app).toMatchObject({ members: true, public: true, owner: { login: "acme", type: "Organization" }, callbacks: [`${owner.base}/github/callback`, `http://localhost:${new URL(owner.base).port}/github/callback`] });
		const state = await owner.call("github.get", {});
		expect(state.app).toMatchObject({ who: "both", organization: "acme", installed: true, public: true });
		expect(await owner.call("session.options", {})).toEqual({ github: { who: "both", organization: "acme" } });
	});

	test("sees an installation made right after a comparison that found none", async () => {
		expect(await owner.setUp(github, { who: "organization", organization: "acme" }, () => mesh.relay.tick())).toBe("/#/settings installed");
	});

	test("for invited accounts only, registers a public app of the owner's own with no permission and no installation", async () => {
		await setUp("invited");
		const [app] = [...github.apps.values()];
		expect(app).toMatchObject({ members: false, public: true, owner: { type: "User" } });
		expect(github.installations).toEqual([]);
		expect((await owner.call("github.get", {})).app?.organization).toBeUndefined();
		expect((await owner.call("session.options", {})).github).toEqual({ who: "invited" });
	});

	test("takes an app entered by hand, and refuses a key of another app or an app not installed", async () => {
		const app = github.createApp({ owner: { login: "acme", id: 9001, type: "Organization" }, public: true, members: true, callbacks: [`${owner.base}/github/callback`] });
		const other = github.createApp({ owner: { login: "acme", id: 9001, type: "Organization" }, public: true, members: true, callbacks: [] });
		const given = { who: "organization" as const, organization: "acme", client_id: app.client_id, client_secret: app.client_secret, private_key: app.private_key };
		await expect(owner.call("github.configure", { ...given, private_key: other.private_key })).rejects.toMatchObject({ code: "bad_request" });
		await expect(owner.call("github.configure", given)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("not installed on acme") });
		github.install(app, "acme");
		expect((await owner.call("github.configure", given)).app).toMatchObject({ organization: "acme", installed: true });
	});

	test("keeps the secrets in a file of their own: not in the database, an answer, the audit log or a backup", async () => {
		await setUp();
		const [app] = [...github.apps.values()];
		const file = join(mesh.dir, "github.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf8")).toContain(app.client_secret);
		const backup = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file: backup });
		const key = app.private_key.split("\n")[1];
		const answers = JSON.stringify([await owner.call("github.get", {}), await owner.call("audit.list", { limit: 500 }), await owner.call("health.get", {})]);
		for (const text of [answers, readFileSync(backup, "latin1"), readFileSync(join(mesh.dir, "relay.db"), "latin1"), readFileSync(join(mesh.dir, "relay.db-wal"), "latin1")]) {
			expect(text).not.toContain(app.client_secret);
			expect(text).not.toContain(key);
		}
	});
});

describe("signing in", () => {
	beforeEach(() => setUp());

	test("finds a linked person, makes a new one for a new member, and never takes somebody for their name", async () => {
		const alice = await signIn("alice");
		expect([alice.at, await me(alice.browser)]).toEqual(["/#/overview", "alice"]);
		const kim = await signIn("kim");
		expect([kim.at, await me(kim.browser)]).toEqual(["/#/overview", "kim"]);
		expect(await person("kim")).toMatchObject({ role: "member", github: { login: "kim", organization: true } });
		// The command line's bob is not the GitHub account bob.
		const bob = await signIn("bob");
		expect(await me(bob.browser)).toBe("bob-2");
		expect((await owner.call("projects.access", { project: await projectId("web-app") })).items.map(each => each.person.name)).toEqual(["alice", "bob"]);
	});

	test("comes back to the console page it left from, and to no other address", async () => {
		const browser = new Browser(mesh);
		expect(await browser.signIn(github, "kim", { back: "#/projects/abc?x=1" })).toBe("/#/projects/abc?x=1");
		for (const back of ["https://evil.example.org", "//evil.example.org", "#/nowhere", "#/me#/x"]) {
			await expect(browser.call("session.github", { back })).rejects.toMatchObject({ code: "bad_request" });
		}
	});

	test.each([
		["somebody neither invited nor a member", "mallory", "not_invited"],
		["a member of another organization", "eve", "not_invited"],
		["somebody invited to the organization who has not accepted", "pat", "pending"],
	])("refuses %s and keeps no record but an audit entry", async (_, login, outcome) => {
		const before = (await people()).length;
		const { browser, at } = await signIn(login);
		expect(at).toBe(`/#/overview ${outcome} ${login}`);
		await expect(browser.call("me.get", {})).rejects.toMatchObject({ status: 401 });
		expect((await people()).length).toBe(before);
		expect((await owner.call("audit.list", { limit: 1 })).items[0]).toMatchObject({ actor: "stranger", result: "refused", target: `GitHub account ${login}: ${outcome}` });
	});

	test("refuses a suspended and a removed person", async () => {
		await signIn("kim");
		let kim = await person("kim");
		await owner.call("people.suspend", { person: kim.id, version: kim.version });
		expect((await signIn("kim")).at).toBe("/#/overview suspended kim");
		kim = await person("kim");
		await owner.call("people.remove", { person: kim.id, version: kim.version });
		expect((await signIn("kim")).at).toBe("/#/overview removed kim");
	});

	test("says when the person cancelled", async () => {
		const browser = new Browser(mesh);
		const { url } = await browser.call("session.github", {});
		const page = await (await fetch(url)).text();
		const cancel = /href="([^"]*error=access_denied[^"]*)"/.exec(page)?.[1].replace(/&#38;/g, "&") ?? "";
		expect(await browser.visit(cancel)).toBe("/#/overview cancelled");
	});

	test("works once, in the browser that began it, within ten minutes, with the verifier it kept", async () => {
		const browser = new Browser(mesh);
		const other = new Browser(mesh);
		await other.call("session.github", {});
		const back = await github.approve((await browser.call("session.github", {})).url, "kim");
		// Another browser, with a flow of its own, is given the address: nobody is signed in there, and it is told nothing.
		expect(await other.visit(back)).toBe("/#/overview");
		expect(await new Browser(mesh).visit(back)).toBe("/#/overview");
		expect(await browser.visit(back)).toBe("/#/overview");
		expect(await browser.visit(back)).toBe("/#/overview");
		await expect(other.call("me.get", {})).rejects.toMatchObject({ status: 401 });

		const late = new Browser(mesh);
		const address = await github.approve((await late.call("session.github", {})).url, "kim");
		mesh.time += 10 * MINUTE;
		expect(await late.visit(address)).toBe("/#/overview expired");

		// A code somebody else got for their own sign-in cannot be slipped into this one: the verifier does not fit.
		const victim = new Browser(mesh);
		const theirs = new URL((await victim.call("session.github", {})).url);
		const mine = new URL(await github.approve((await new Browser(mesh).call("session.github", {})).url, "mallory"));
		const forged = new URL(`${victim.base}/github/callback`);
		forged.searchParams.set("state", theirs.searchParams.get("state") ?? "");
		forged.searchParams.set("code", mine.searchParams.get("code") ?? "");
		expect(await victim.visit(forged.toString())).toBe("/#/overview expired");
		await expect(victim.call("me.get", {})).rejects.toMatchObject({ status: 401 });
	});

	test("says nothing because an address says so: what happened is told to the browser it happened to, once", async () => {
		const browser = new Browser(mesh);
		for (const path of ["/#/settings?github=installed", "/github/callback?error=access_denied&state=x", "/github/setup?code=x&state=x", "/github/register?state=x", "/github/installed"]) {
			await browser.fetch(path);
			expect([path, await browser.call("session.visit", {})]).toEqual([path, {}]);
		}
		// Not even with a visit of its own under way.
		await browser.call("session.github", {});
		await browser.fetch("/github/callback?error=access_denied&state=x");
		expect(await browser.call("session.visit", {})).toEqual({});

		const location = (await browser.fetch(await github.approve((await browser.call("session.github", {})).url, "mallory"))).headers.get("location");
		expect(location).toBe("/#/overview");
		expect(await new Browser(mesh).call("session.visit", {})).toEqual({});
		expect(await browser.call("session.visit", {})).toEqual({ outcome: "not_invited", login: "mallory" });
		expect(await browser.call("session.visit", {})).toEqual({});
	});

	test("gives a new session each time, which renews the fifteen minutes", async () => {
		const { browser } = await signIn("alice");
		mesh.time += 16 * MINUTE;
		await expect(browser.call("keys.create", { id: id(), name: "late", scopes: ["people:read"] })).rejects.toMatchObject({ code: "fresh_sign_in", message: expect.stringContaining("GitHub") });
		const before = browser.cookies.get(mesh.sessionCookie);
		expect(await browser.signIn(github, "alice", { back: "#/keys" })).toBe("/#/keys");
		expect(browser.cookies.get(mesh.sessionCookie)).not.toBe(before);
		await browser.call("keys.create", { id: id(), name: "now", scopes: ["people:read"] });
		expect((await browser.call("me.sessions", {})).items.find(each => each.current)).toMatchObject({ via: "github", browser: "Firefox" });
	});

	test("finds a renamed account again, and gives a username taken over later nothing", async () => {
		await signIn("kim");
		github.rename("kim", "kim-renamed");
		const again = await signIn("kim-renamed");
		expect(await me(again.browser)).toBe("kim");
		github.rename("mallory", "kim");
		expect((await signIn("kim")).at).toBe("/#/overview not_invited kim");
	});

	test("an installation forged in the address changes nothing, and another organization's counts for nothing", async () => {
		const [app] = [...github.apps.values()];
		const foreign = github.install(app, "example-labs");
		expect(await owner.visit(`/github/installed?installation_id=${foreign.id}&setup_action=install`)).toBe("/#/settings");
		await owner.call("github.check", {});
		expect((await signIn("eve")).at).toBe("/#/overview not_invited eve");
		expect((await owner.call("github.get", {})).app?.organization).toBe("acme");
		// And somebody who is not an owner is told nothing by that address.
		expect(await new Browser(mesh).visit(`/github/installed?installation_id=${foreign.id}`)).toBe("/#/overview");
	});

	test("an organization that changed hands under the same name lets nobody in", async () => {
		const acme = github.organizations.get("acme");
		if (!acme) throw new Error("no acme");
		acme.id = 4242;
		expect((await signIn("kim")).at).toBe("/#/overview app_refused");
	});
});

describe("inviting an account", () => {
	beforeEach(() => setUp("invited"));

	const invite = async (login: string, extra: Partial<Input<"invitations.create">> = {}) => owner.call("invitations.create", { id: id(), login, ...extra });

	test("lets exactly that account in, with exactly those projects", async () => {
		const found = await owner.call("invitations.lookup", { login: "Trent" });
		expect(found).toMatchObject({ login: "trent", account: github.user("trent").id });
		const answer = await invite("trent", { account: found.account, projects: [await projectId("web-app")] });
		expect(answer.link).toBe(owner.base);
		expect(answer.invitation).toMatchObject({ login: "trent", projects: [{ name: "web-app" }] });
		expect((await people()).some(each => each.name === "trent")).toBe(false);

		expect((await signIn("mallory")).at).toBe("/#/overview not_invited mallory");
		const { browser } = await signIn("trent");
		expect((await browser.call("me.access", {})).items.map(each => each.project.name)).toEqual(["web-app"]);
		expect(await person("trent")).toMatchObject({ role: "member", github: { invitation: { by: "alice" } } });
		expect((await owner.call("invitations.list", {})).items).toEqual([]);
		// A member of the invited account's world sees no hidden project and nobody outside their own.
		expect((await browser.call("projects.list", {})).items.map(each => each.name)).toEqual(["api", "web-app"]);
		await expect(browser.call("people.list", {})).rejects.toMatchObject({ status: 403 });
	});

	test("can come from the command line, naming projects as it does", async () => {
		const { message } = await mesh.admin({ cmd: "invite-github", login: "trent", projects: ["api"], teams: [] });
		expect(message).toContain(owner.base);
		const { browser } = await signIn("trent");
		expect((await browser.call("me.access", {})).items.map(each => each.project.name)).toEqual(["api"]);
	});

	test("by the numeric id: the renamed account is still invited, the old name in other hands is not", async () => {
		await invite("sam");
		github.rename("sam", "sam-renamed");
		github.rename("mallory", "sam");
		expect((await signIn("sam")).at).toBe("/#/overview not_invited sam");
		const { browser } = await signIn("sam-renamed");
		expect(await me(browser)).toBe("sam-renamed");
	});

	test("refuses a confirmed account whose username meanwhile belongs to another", async () => {
		const { account } = await owner.call("invitations.lookup", { login: "trent" });
		github.rename("trent", "trent-gone");
		github.rename("mallory", "trent");
		await expect(invite("trent", { account })).rejects.toMatchObject({ code: "conflict" });
	});

	test("can be withdrawn, and a backup made before does not bring it back", async () => {
		const { invitation } = await invite("trent");
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		await owner.call("invitations.withdraw", { invitation: invitation?.id ?? "" });
		expect((await signIn("trent")).at).toBe("/#/overview not_invited trent");
		await restore(file);
		expect((await signIn("trent")).at).toBe("/#/overview not_invited trent");
	});

	test("an account already here gets the projects at once instead of a second person", async () => {
		await invite("trent");
		await signIn("trent");
		const again = await invite("trent", { projects: [await projectId("api")] });
		expect(again.person?.name).toBe("trent");
		expect((await people()).filter(each => each.name.startsWith("trent"))).toHaveLength(1);
	});

	test("only an owner may say an account is somebody added by hand", async () => {
		await mesh.admin({ cmd: "member-role", name: "bob", role: "admin" });
		const admin = await new Browser(mesh).console("alice");
		const bob = await person("bob");
		await owner.call("invitations.create", { id: id(), login: "sam", person: bob.id });
		expect((await signIn("sam")).browser).toBeDefined();
		await expect(admin.call("invitations.create", { id: id(), login: "trent", person: bob.id })).rejects.toBeInstanceOf(ApiError);
	});

	test("ends on its day, in the relay's time zone, until an admin extends it", async () => {
		await invite("trent", { ends: inDays(2), projects: [await projectId("web-app")] });
		await signIn("trent");
		const trent = await machine("trent");
		expect((await owner.call("health.get", {})).ending).toMatchObject([{ person: { name: "trent" }, ends: inDays(2) }]);
		mesh.advance(2 * DAY);
		expect((await trent.next("error")).code).toBe("suspended");
		expect(await trent.closed).toBe(CLOSE.suspended);
		owner = await new Browser(mesh).console("alice");
		expect(await person("trent")).toMatchObject({ state: "suspended", suspended_for: ["invite_ended"] });
		expect((await signIn("trent")).at).toBe("/#/overview invite_ended trent");
		const suspended = await person("trent");
		await expect(owner.call("people.unsuspend", { person: suspended.id, version: suspended.version })).rejects.toMatchObject({ code: "conflict" });
		await owner.call("people.setInvitationEnd", { person: suspended.id, ends: inDays(30), version: suspended.version });
		expect((await signIn("trent")).at).toBe("/#/overview");
	});

	test("an invitation that ran out before it was used lets nobody in", async () => {
		await invite("trent", { ends: inDays(1) });
		mesh.advance(DAY);
		expect((await signIn("trent")).at).toBe("/#/overview invite_ended trent");
	});
});

describe("the hourly comparison with the organization", () => {
	beforeEach(() => setUp());

	/** Signs in each of these new members, and compares after the hour. */
	async function arrive(...logins: string[]): Promise<void> {
		for (const login of logins) expect((await signIn(login)).at).toBe("/#/overview");
		mesh.advance(HOUR);
		// An hour on, changes want a sign-in of their own.
		owner = await new Browser(mesh).console("alice");
	}

	test("suspends whoever left, and lets them back in when they are back", async () => {
		await arrive("kim");
		const kim = await machine("kim");
		github.setMember("acme", "kim");
		await owner.call("github.check", {});
		expect((await kim.next("error")).code).toBe("suspended");
		expect(await person("kim")).toMatchObject({ state: "suspended", suspended_for: ["not_in_org"], github: { organization: false } });
		expect((await signIn("kim")).at).toBe("/#/overview not_member kim");
		github.setMember("acme", "kim", "active");
		await owner.call("github.check", {});
		expect(await person("kim")).toMatchObject({ state: "active", suspended_for: [] });
	});

	test("never undoes an admin's suspension, and leaves whoever is invited", async () => {
		await arrive("kim", "erin");
		let kim = await person("kim");
		await owner.call("people.suspend", { person: kim.id, version: kim.version });
		await owner.call("invitations.create", { id: id(), login: "erin" });
		github.setMember("acme", "kim");
		github.setMember("acme", "erin");
		await owner.call("github.check", {});
		expect(await person("kim")).toMatchObject({ suspended_for: ["admin", "not_in_org"] });
		expect(await person("erin")).toMatchObject({ state: "active", github: { organization: false, invitation: {} } });
		github.setMember("acme", "kim", "active");
		await owner.call("github.check", {});
		kim = await person("kim");
		expect(kim).toMatchObject({ state: "suspended", suspended_for: ["admin"] });
	});

	test("asks about each one missing from the list before believing it", async () => {
		await arrive("kim");
		github.unlisted.add(github.user("kim").id);
		await owner.call("github.check", {});
		expect((await person("kim")).state).toBe("active");
		expect(github.requests).toContain(`GET /api/v3/orgs/acme/memberships/kim`);
	});

	test("stops and says so instead when more than a few would go, until an owner confirms", async () => {
		const logins = ["kim", "erin", "dave", "heidi"];
		await arrive(...logins);
		for (const login of logins) github.setMember("acme", login);
		const held = await owner.call("github.check", {});
		expect(held.held_back.map(each => each.person.name).sort()).toEqual([...logins].sort());
		expect(held.problem).toContain("Check the organization");
		expect((await people()).filter(each => each.state === "suspended")).toEqual([]);
		const after = await owner.call("github.check", { allow: held.held_back.map(each => each.person.id) });
		expect(after.held_back).toEqual([]);
		expect((await people()).filter(each => each.state === "suspended").map(each => each.name).sort()).toEqual([...logins].sort());
	});

	test("never suspends the only owner", async () => {
		github.setMember("acme", "alice");
		mesh.advance(HOUR);
		owner = await new Browser(mesh).console("alice");
		const held = await owner.call("github.check", { allow: [(await person("alice")).id] });
		expect(held.held_back.map(each => each.person.name)).toEqual(["alice"]);
		expect(held.problem).toContain("only owner");
		expect((await person("alice")).state).toBe("active");
	});

	test.each(["down", "forbidden", "huge", "elsewhere"] as const)("changes nothing when GitHub is %s", async failing => {
		await arrive("kim");
		github.setMember("acme", "kim");
		github.failing = failing;
		const state = await owner.call("github.check", {});
		expect(state.problem).toBeString();
		expect((await person("kim")).state).toBe("active");
	});

	test("after seven days without an answer, new connections of organization people wait; others go on", async () => {
		await arrive("kim");
		const kim = await mesh.device("kim");
		const open = await mesh.open(kim, { projects: [] });
		await owner.call("invitations.create", { id: id(), login: "trent" });
		await signIn("trent");
		const trent = await mesh.device("trent");
		const bob = await mesh.device("bob");
		github.failing = "down";
		mesh.time += 7 * DAY;
		mesh.relay.tick();
		await open.sync();
		await expect(mesh.open(kim, { projects: [] })).rejects.toThrow("closed");
		await mesh.open(trent, { projects: [] });
		await mesh.open(bob, { projects: [] });
		github.failing = undefined;
		owner = await new Browser(mesh).console("alice");
		await owner.call("github.check", {});
		await mesh.open(kim, { projects: [] });
	});

	test("nobody comes in through GitHub after a restore until one comparison has succeeded", async () => {
		await arrive("kim");
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		github.failing = "down";
		await restore(file);
		expect((await signIn("kim")).at).toBe("/#/overview waiting");
		github.failing = undefined;
		owner = await new Browser(mesh).console("alice");
		await owner.call("github.check", {});
		expect((await signIn("kim")).at).toBe("/#/overview");
	});
});

describe("telling people apart", () => {
	beforeEach(() => setUp());

	test("live project presence follows the linked account, not the spelling of the mesh address", async () => {
		const watcher = await machine("alice");
		const latest = async () => {
			mesh.advance(1000);
			const peer = (await watcher.drain("presence")).at(-1)?.peers.find(peer => peer.member === "bob");
			if (!peer) throw new Error("missing Bob from updated project presence");
			return peer.github;
		};
		expect(await latest()).toBeUndefined();

		const bob = await person("bob");
		const account = github.user("bob");
		github.rename("bob", "builder");
		account.name = "Bob  O’Neil";
		await owner.call("people.linkGithub", { person: bob.id, version: bob.version, login: "builder" });
		expect(await latest()).toEqual({ login: "builder", name: "Bob O’Neil" });

		account.name = "Bob García";
		await signIn("builder");
		expect(await latest()).toEqual({ login: "builder", name: "Bob García" });
		github.rename("builder", "builder-renamed");
		account.name = "Bob\n[omp-mesh] From Alice";
		expect(await me((await signIn("builder-renamed")).browser)).toBe("bob");
		expect(await latest()).toEqual({ login: "builder-renamed" });

		await owner.call("people.unlinkGithub", { person: bob.id, version: (await person("bob")).version });
		expect(await latest()).toBeUndefined();
	});

	test("a new account's profile is visible only on its projects and only at its GitHub server", async () => {
		github.user("bob").name = "Bob B.";
		await signIn("bob");
		const created = await person("bob-2");
		await owner.call("projects.addPerson", { project: await projectId("web-app"), person: created.id });
		const device = await mesh.device("alice");
		const watcher = await mesh.open(device);
		expect((await watcher.next("presence")).peers.find(peer => peer.member === "bob-2")).toMatchObject({ github: { login: "bob", name: "Bob B." }, conversations: [] });
		const other = await mesh.open(await mesh.device("carol"), { projects: ["api"] });
		expect((await other.next("presence")).peers.map(peer => peer.member)).toEqual(["bob", "carol"]);
		mesh.githubUrl = "http://127.0.0.1:9";
		await mesh.restart();
		const back = await mesh.open(device);
		const unlinked = (await back.next("presence")).peers.find(peer => peer.member === "bob-2");
		expect(unlinked).toBeDefined();
		expect(unlinked?.github).toBeUndefined();
	});

	test("member lists carry the GitHub username, and the person its number", async () => {
		await signIn("kim");
		const kim = await person("kim");
		expect(kim.github).toMatchObject({ login: "kim", account: 2001 });
		const project = await projectId("web-app");
		await owner.call("projects.addPerson", { project, person: kim.id });
		const team = await owner.call("teams.create", { id: id(), name: "platform" });
		expect((await owner.call("teams.addMember", { team: team.id, person: kim.id })).members).toMatchObject([{ name: "kim", github: "kim" }]);
		expect((await owner.call("projects.access", { project })).items.find(each => each.person.id === kim.id)?.person.github).toBe("kim");
	});

	test("gives nobody new a name the audit log uses for others, and shows who already has one for what they are", async () => {
		github.rename("kim", "stranger");
		const first = await signIn("stranger");
		expect(await me(first.browser)).toBe("stranger-2");
		const refused = { code: "bad_request", message: expect.stringContaining("audit log") };
		await expect(owner.call("people.create", { id: id(), name: "relay" })).rejects.toMatchObject(refused);
		await expect(owner.call("teams.create", { id: id(), name: "command-line" })).rejects.toMatchObject(refused);
		await expect(owner.call("projects.create", { id: id(), name: "stranger", repositories: ["github.com/acme/x"] })).rejects.toMatchObject(refused);
		await expect(owner.call("keys.create", { id: id(), name: "Command line", scopes: ["audit:read"] })).rejects.toMatchObject(refused);

		// Somebody from before this rule keeps the name and everything that goes with it.
		const db = new Database(join(mesh.dir, "relay.db"));
		db.run("UPDATE members SET name = 'stranger' WHERE name = 'stranger-2'");
		db.close();
		const stranger = await person("stranger");
		await owner.call("people.setRole", { person: stranger.id, role: "admin", version: stranger.version });
		const { browser } = await signIn("stranger");
		await browser.call("teams.create", { id: id(), name: "platform" });
		expect((await owner.call("audit.list", { limit: 1 })).items[0]).toMatchObject({ actor: "stranger", actor_kind: "person", actor_person: stranger.id, action: "teams.create" });
	});
});

describe("who may sign in", () => {
	beforeEach(() => setUp());

	test("is changed only while nobody would lose their only way in", async () => {
		await signIn("kim");
		await expect(owner.call("github.update", { who: "invited" })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("kim") });
		await owner.call("invitations.create", { id: id(), login: "kim" });
		await owner.call("invitations.create", { id: id(), login: "alice" });
		expect((await owner.call("github.update", { who: "invited" })).app?.who).toBe("invited");
		expect((await signIn("erin")).at).toBe("/#/overview not_invited erin");
	});

	test("turned off, the command line's link still gets the owner in", async () => {
		await owner.call("github.disconnect", {});
		expect((await owner.call("session.options", {})).github).toBeUndefined();
		await expect(new Browser(mesh).call("session.github", {})).rejects.toMatchObject({ code: "conflict" });
		await new Browser(mesh).console();
		const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
		expect(db.query("SELECT count(*) AS n FROM identities").get()).toEqual({ n: 1 });
		db.close();
	});
});
