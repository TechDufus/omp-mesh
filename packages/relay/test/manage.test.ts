/** Managing people, teams and projects: what ends, what stays, and what an open connection is told. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ApiError, type Call, createClient, type OperationId } from "@omp-mesh/api";
import { CLOSE, generateKey, newNonce, PROTO, signStatement } from "@omp-mesh/protocol";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
let owner: Call;

beforeEach(async () => {
	mesh = await Mesh.team();
	owner = await signIn(mesh, "olga");
});
afterEach(() => mesh.stop());

/** A browser signed in with the command line's link, as the console does it. */
async function signIn(mesh: Mesh, name?: string): Promise<Call> {
	const { message } = await mesh.admin({ cmd: "console", name });
	const base = mesh.relay.url.replace(/^ws/, "http");
	let cookie = "";
	const call = createClient({
		base,
		fetch: async (url, init) => {
			const response = await fetch(url, { ...init, headers: { ...init.headers, origin: base, cookie } });
			cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
			return response;
		},
	});
	await call("session.open", { token: (message ?? "").split("=")[1] });
	return call;
}

const id = () => crypto.randomUUID();

async function personId(name: string): Promise<string> {
	const found = (await owner("people.list", {})).items.find(person => person.name === name);
	if (!found) throw new Error(`no ${name}`);
	return found.id;
}

const person = async (name: string) => owner("people.get", { person: await personId(name) });

async function projectId(name: string): Promise<string> {
	const found = (await owner("projects.list", {})).items.find(project => project.name === name);
	if (!found) throw new Error(`no ${name}`);
	return found.id;
}

/** The projects of the last `welcome` a conversation was sent, if it was sent one. */
const joined = async (peer: Peer): Promise<string[] | undefined> => (await peer.drain("welcome")).at(-1)?.joined;

describe("access through a team and directly", () => {
	let alice: Peer;
	let bob: Peer;
	let team: string;
	let webApp: string;
	let bobId: string;
	let held: string;

	beforeEach(async () => {
		webApp = await projectId("web-app");
		bobId = await personId("bob");
		team = (await owner("teams.create", { id: id(), name: "platform" })).id;
		await owner("teams.addMember", { team, person: bobId });
		await owner("teams.addProject", { team, project: webApp });
		alice = await mesh.open(await mesh.device("alice"));
		bob = await mesh.open(await mesh.device("bob"));
		held = (await alice.say({ to: "bob@web-app", project: "web-app" })).id;
		const offer = await bob.next("offer", frame => frame.delivery === held);
		await bob.ack(held, offer.attempt, "held", "waiting");
		await alice.receipts(held);
	});

	test("both reasons are named", async () => {
		const [access] = (await owner("people.access", { person: bobId })).items.filter(item => item.project.name === "web-app");
		expect(access.reasons.map(reason => [reason.via, reason.team?.name, reason.by])).toEqual([
			["direct", undefined, "command line"],
			["team", "platform", "olga"],
		]);
	});

	test("taking one reason away ends nothing", async () => {
		const { remains } = await owner("projects.removePerson", { project: webApp, person: bobId });
		expect(remains).toMatchObject([{ via: "team" }]);
		expect(await joined(bob)).toBeUndefined();
		expect(await alice.receipts(held)).toEqual([]);
		expect(await alice.stateOf(held)).toBe("held");
	});

	const lastReason: [string, () => Promise<unknown>][] = [
		["the person leaves the team", () => owner("teams.removeMember", { team, person: bobId })],
		["the team loses the project", () => owner("teams.removeProject", { team, project: webApp })],
		["the team is deleted", async () => owner("teams.delete", { team, version: (await owner("teams.get", { team })).version })],
		["the project is archived", async () => owner("projects.update", { project: webApp, archived: true, version: (await owner("projects.get", { project: webApp })).version })],
	];

	test.each(lastReason)("ends it at once when %s", async (how, end) => {
		// Archiving ends it whatever the reasons; the others need the direct membership gone first.
		if (how !== "the project is archived") await owner("projects.removePerson", { project: webApp, person: bobId });
		await bob.drain("welcome");
		const started = performance.now();
		await end();
		const welcome = await bob.next("welcome", frame => !frame.joined.includes("web-app"));
		expect(performance.now() - started).toBeLessThan(1000);
		expect(welcome.joined).toEqual(["api"]);
		expect(await alice.next("receipt", frame => frame.id === held)).toMatchObject({ state: "refused", reason: "not_member" });
		expect((await alice.say({ to: "bob@web-app", project: "web-app" })).error).toBe("not_found");
	});

	test("the right to reply ends with it", async () => {
		const api = await projectId("api");
		const question = (await alice.say({ to: "anyone@web-app", project: "web-app" })).id;
		await bob.accept(question);
		// Bob leaves the project the question was asked of: he may no longer answer somebody who shares nothing else.
		await owner("projects.removePerson", { project: webApp, person: bobId });
		await owner("teams.removeMember", { team, person: bobId });
		expect((await bob.say({ to: alice.address, project: "api", reply_to: question })).error).toBe("not_found");
		expect((await owner("projects.access", { project: api })).items.map(item => item.person.name)).toEqual(["bob", "carol"]);
	});
});

describe("suspension", () => {
	let laptop: Device;
	let alice: Peer;
	let bob: Peer;
	let bobId: string;

	beforeEach(async () => {
		laptop = await mesh.device("bob");
		alice = await mesh.open(await mesh.device("alice"));
		bob = await mesh.open(laptop);
		bobId = await personId("bob");
	});

	const suspend = async () => owner("people.suspend", { person: bobId, version: (await person("bob")).version });

	/** `hi`, then one short request of a machine; the relay's answer. */
	async function ask(request: "catalog_get" | "hi", code?: string) {
		const client = await mesh.connect();
		const nonce = newNonce();
		client.write({ t: "hi", proto: PROTO, nonce, code });
		if (request === "catalog_get") {
			const challenge = await client.next("challenge");
			const sig = signStatement(laptop.key, ["catalog-get", mesh.relay.relayKey, nonce, challenge.nonce, laptop.id]);
			client.write({ t: "catalog_get", device: laptop.id, sig });
		}
		return [(await client.next("error")).code, await client.closed];
	}

	test("puts their machines out at once, withdraws what they sent and refuses what was for them", async () => {
		// A machine that is half way through joining.
		const code = await mesh.code("bob");
		const joining = await mesh.challenge(code.id);
		const theirs = (await bob.say({ to: "alice@web-app", project: "web-app" })).id;
		const offer = await alice.next("offer", frame => frame.delivery === theirs);
		const forThem = (await alice.say({ to: "bob@web-app", project: "web-app" })).id;

		await suspend();
		expect((await bob.next("error")).code).toBe("suspended");
		expect(await bob.closed).toBe(CLOSE.suspended);
		expect((await alice.next("gone")).delivery).toBe(theirs);
		alice.write({ t: "take", delivery: theirs, attempt: offer.attempt, run: false });
		expect((await alice.next("gone")).delivery).toBe(theirs);
		expect(await alice.stateOf(forThem)).toBe("refused");

		await expect(mesh.open(laptop)).rejects.toThrow("closed");
		expect(await ask("catalog_get")).toEqual(["suspended", CLOSE.suspended]);
		// The code it began with ended with the suspension.
		expect(await ask("hi", code.id)).toEqual(["unauthorized", CLOSE.unauthorized]);
		const key = generateKey();
		const { client, nonce, challenge } = joining;
		const sig = signStatement(key, ["enroll", mesh.relay.relayKey, nonce, challenge.nonce, code.id, code.secret, key.publicKey, "desk"]);
		client.write({ t: "enroll", code: code.id, secret: code.secret, key: key.publicKey, name: "desk", sig });
		expect([(await client.next("error")).code, await client.closed]).toEqual(["suspended", CLOSE.suspended]);
		expect((await alice.say({ to: "bob@web-app", project: "web-app" })).error).toBe("not_found");
	});

	test("lifted, their machines come back by themselves with the projects they had", async () => {
		await suspend();
		await owner("people.unsuspend", { person: bobId, version: (await person("bob")).version });
		const again = await mesh.open(laptop);
		expect(again.welcome.joined).toEqual(["api", "web-app"]);
	});

	test("ends their browser sessions and the keys they made", async () => {
		await mesh.admin({ cmd: "member-role", name: "bob", role: "owner" });
		const browser = await signIn(mesh, "bob");
		const made = await browser("keys.create", { id: id(), name: "bobs", scopes: ["people:read"] });
		const key = createClient({ base: mesh.relay.url.replace(/^ws/, "http"), headers: { authorization: `Bearer ${made.secret}` } });
		await key("people.list", {});
		await suspend();
		await expect(browser("me.get", {})).rejects.toMatchObject({ status: 401 });
		await expect(key("people.list", {})).rejects.toMatchObject({ status: 401 });
		await owner("people.unsuspend", { person: bobId, version: (await person("bob")).version });
		await expect(browser("me.get", {})).rejects.toMatchObject({ status: 401 });
		await expect(key("people.list", {})).rejects.toMatchObject({ status: 401 });
	});
});

describe("a new project", () => {
	const listed = async (name: string) => !(await owner("projects.get", { project: await projectId(name) })).hidden;

	test("is listed only to those on it until it is opened or the setting says otherwise", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		await alice.drain("catalog");
		await mesh.admin({ cmd: "project-add", name: "docs", remotes: ["https://github.com/acme/docs"] });
		expect(await listed("docs")).toBe(false);
		expect(await alice.drain("catalog")).toEqual([]);
		await mesh.admin({ cmd: "project-add", name: "site", remotes: ["https://github.com/acme/site"], hidden: false });
		expect(await listed("site")).toBe(true);

		const { version } = await owner("settings.get", {});
		await owner("settings.update", { new_projects_hidden: false, version });
		await mesh.admin({ cmd: "project-add", name: "tools", remotes: ["https://github.com/acme/tools"] });
		expect(await listed("tools")).toBe(true);
		// What existed keeps what it had.
		expect(await listed("docs")).toBe(false);
	});
});

describe("two admins and repeats", () => {
	test("the second change of one version fails", async () => {
		const project = await owner("projects.get", { project: await projectId("web-app") });
		await owner("projects.update", { project: project.id, hidden: true, version: project.version });
		await expect(owner("projects.update", { project: project.id, hidden: false, version: project.version })).rejects.toMatchObject({ status: 412, code: "version_mismatch" });
	});

	test("a repeated creation returns the same thing without its secret, and another input under its id is refused", async () => {
		const made = { id: id(), name: "reader", scopes: ["people:read" as const] };
		const first = await owner("keys.create", made);
		expect(first.secret).toStartWith("ompm_sk_");
		const again = await owner("keys.create", made);
		expect(again).toEqual({ key: first.key });
		await expect(owner("keys.create", { ...made, name: "writer" })).rejects.toMatchObject({ code: "id_conflict" });
		await expect(owner("teams.create", { id: made.id, name: "platform" })).rejects.toMatchObject({ code: "id_conflict" });
		expect((await owner("keys.list", {})).items).toHaveLength(1);
	});

	test("an admin who is no longer one ends their keys, unless another took them over", async () => {
		await mesh.admin({ cmd: "member-role", name: "alice", role: "owner" });
		const alice = await signIn(mesh, "alice");
		const ended = await alice("keys.create", { id: id(), name: "ended", scopes: ["people:read"] });
		const taken = await alice("keys.create", { id: id(), name: "taken", scopes: ["people:read"] });
		const rotated = await owner("keys.rotate", { key: taken.key.id });
		await mesh.admin({ cmd: "member-role", name: "alice", role: "member" });
		const base = mesh.relay.url.replace(/^ws/, "http");
		const list = (secret = "") => createClient({ base, headers: { authorization: `Bearer ${secret}` } })("people.list", {});
		await expect(list(ended.secret)).rejects.toMatchObject({ status: 401 });
		await expect(list(taken.secret)).rejects.toMatchObject({ status: 401 });
		expect((await list(rotated.secret)).items.length).toBeGreaterThan(0);
	});
});

describe("owners and names", () => {
	test("the last owner is not demoted, suspended or removed", async () => {
		const olga = await person("olga");
		for (const attempt of [
			() => owner("people.setRole", { person: olga.id, role: "admin", version: olga.version }),
			() => owner("people.suspend", { person: olga.id, version: olga.version }),
			() => owner("people.remove", { person: olga.id, version: olga.version }),
		]) {
			await expect(attempt()).rejects.toMatchObject({ code: "last_owner" });
		}
	});

	test("a name is never given out twice, renamed and removed people's included", async () => {
		const dave = await owner("people.create", { id: id(), name: "dave" });
		const renamed = await owner("people.rename", { person: dave.id, name: "david", version: dave.version });
		await expect(owner("people.create", { id: id(), name: "dave" })).rejects.toMatchObject({ code: "name_taken" });
		await owner("people.remove", { person: renamed.id, version: renamed.version });
		await expect(owner("people.create", { id: id(), name: "david" })).rejects.toMatchObject({ code: "name_taken" });
		await expect(mesh.admin({ cmd: "member-add", name: "dave", projects: ["api"] })).rejects.toThrow("never given out twice");
	});

	test("a person with a machine keeps their name", async () => {
		await mesh.device("bob");
		const bob = await person("bob");
		await expect(owner("people.rename", { person: bob.id, name: "robert", version: bob.version })).rejects.toMatchObject({ code: "conflict" });
	});
});

describe("a machine joined with a browser's code", () => {
	/** Joins with the code `me.createCode` gave and reports whether the machine counts as the person's own. */
	async function join(browser: Call, name: string): Promise<boolean> {
		const { code } = await browser("me.createCode", { id: id() });
		const [, codeId, secret] = (code ?? "").split(":");
		const key = generateKey();
		const client = await mesh.enroll({ id: codeId, secret }, key, name);
		const { device } = await client.next("enrolled");
		return (await mesh.open({ member: "olga", id: device, name, key }, { projects: [] })).welcome.vouched;
	}

	test("is trusted only as the person's first ever, even when no other is left", async () => {
		expect(await join(owner, "first")).toBe(true);
		const [first] = (await owner("me.machines", {})).items;
		await owner("me.removeMachine", { machine: first.id });
		expect(await join(owner, "second")).toBe(false);
	});
});

describe("the audit log", () => {
	test("names who did what to whom, refusals included, and cannot be changed through the API", async () => {
		await mesh.admin({ cmd: "member-role", name: "alice", role: "admin" });
		const bobId = await personId("bob");
		const olga = await person("olga");
		await mesh.admin({ cmd: "member-role", name: "alice", role: "owner" });
		const alice = await signIn(mesh, "alice");
		await mesh.admin({ cmd: "member-role", name: "alice", role: "admin" });
		await expect(alice("people.suspend", { person: olga.id, version: olga.version })).rejects.toBeInstanceOf(ApiError);
		await alice("projects.removePerson", { project: await projectId("web-app"), person: bobId });
		const [done, refused] = (await alice("audit.list", { limit: 2 })).items;
		expect(refused).toMatchObject({ actor: "alice", action: "people.suspend", target: "olga", result: "refused" });
		expect(done).toMatchObject({ actor: "alice", action: "projects.removePerson", target: "bob → project web-app", result: "ok" });
		const lines = (await alice("audit.export", {})).trim().split("\n").map(line => JSON.parse(line).action as OperationId);
		expect(lines.slice(-2)).toEqual(["people.suspend", "projects.removePerson"]);
		expect((await alice("audit.list", { person: bobId })).items[0].target).toBe("bob → project web-app");
	});
});
