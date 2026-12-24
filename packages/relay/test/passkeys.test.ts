/**
 * Passkeys for owners and admins: what a session may do without one, how the first is registered, and every check of
 * WebAuthn Level 3's two ceremonies (§7.1 registering, §7.2 confirming), named by their step.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApiError, createClient, type Person, type Role } from "@omp-mesh/api";
import { MINUTE } from "@omp-mesh/protocol";
import { relyingParty } from "../src/passkey/policy";
import { type InventedGithub, startGithub } from "../src/seed-github";
import { startRelay } from "../src/server";
import { restoreBackup } from "../src/store/backup";
import { type Algorithm, Authenticator, BE, BS, type Fault, UP, UV } from "./authenticator";
import { Browser } from "./browser";
import { Mesh } from "./harness";

let github: InventedGithub;
let mesh: Mesh;
/** olga came with the command line's link; alice is an admin, bob a member, both with GitHub accounts linked. */
let olga: Browser;

beforeEach(async () => {
	github = startGithub({ now: () => mesh.time });
	mesh = await Mesh.team(github.url);
	mesh.requirePasskeys = true;
	await mesh.restart();
	olga = await new Browser(mesh).console("olga");
	const app = github.createApp({ owner: { login: "acme", id: 9001, type: "Organization" }, public: true, members: true, callbacks: [`${olga.base}/github/callback`] });
	github.install(app, "acme");
	await olga.call("github.configure", { who: "organization", organization: "acme", client_id: app.client_id, client_secret: app.client_secret, private_key: app.private_key });
	for (const name of ["alice", "bob"]) await olga.call("people.linkGithub", { person: (await person(name)).id, login: name, version: (await person(name)).version });
	await role("alice", "admin");
});
afterEach(async () => {
	await mesh.stop();
	github.stop();
});

const id = () => crypto.randomUUID();

/** A relay started again is on another port, which the app is told about. */
function moved(): void {
	for (const app of github.apps.values()) app.callbacks.push(`${mesh.relay.url.replace(/^ws/, "http")}/github/callback`);
}

async function person(name: string): Promise<Person> {
	const found = (await olga.call("people.list", {})).items.find(each => each.name === name);
	if (!found) throw new Error(`no ${name}`);
	return found;
}
const role = async (name: string, to: Role) => olga.call("people.setRole", { person: (await person(name)).id, role: to, version: (await person(name)).version });

/** A browser signed in with GitHub and nothing else. */
async function signIn(name: string): Promise<Browser> {
	const browser = new Browser(mesh);
	expect(await browser.signIn(github, name)).toBe("/#/overview");
	return browser;
}

/** Where passkeys are used on this relay, as the console is told. */
const origin = async (browser: Browser) => (await browser.call("me.get", {})).passkeys.origin ?? "";

async function register(browser: Browser, authenticator: Authenticator, options: { code?: string; name?: string; fault?: Fault } = {}) {
	const { code, name = "laptop", fault } = options;
	const asked = await browser.call("me.passkeyOptions", { code });
	return browser.call("me.registerPasskey", { name, code, ...authenticator.create(asked, await origin(browser), fault) });
}

async function confirm(browser: Browser, authenticator: Authenticator, fault?: Fault) {
	const asked = await browser.call("session.passkeyOptions", {});
	return browser.call("session.passkey", authenticator.get(asked, await origin(browser), fault));
}

const codeFor = async (name: string) => (await olga.call("people.createPasskeyCode", { id: id(), person: (await person(name)).id })).code ?? "";

/** alice, an admin, with a passkey of this kind, registered with olga's code. */
async function enrolled(authenticator = new Authenticator()): Promise<Browser> {
	const alice = await signIn("alice");
	await register(alice, authenticator, { code: await codeFor("alice") });
	return alice;
}

const refused = (why?: string) => ({ code: "passkey_refused", ...(why && { message: expect.stringContaining(why) }) });
const required = { code: "passkey_required" };

describe("without a passkey, an owner or admin signed in with GitHub is a member", () => {
	test("in what the session may do, until confirmed, and then has the rights of the role", async () => {
		const authenticator = new Authenticator();
		await enrolled(authenticator);
		const alice = await signIn("alice");
		expect(await alice.call("me.get", {})).toMatchObject({ role: "admin", rights: "member", passkeys: { required: true, confirmed: false, registered: 1 } });
		await expect(alice.call("people.list", {})).rejects.toMatchObject(required);
		// Nothing of hers that would let another machine speak as her.
		await expect(alice.call("me.createCode", { id: id() })).rejects.toMatchObject(required);
		await alice.call("me.access", {});

		const before = alice.cookies.get(mesh.sessionCookie) ?? "";
		expect(await confirm(alice, authenticator)).toMatchObject({ rights: "admin", passkeys: { confirmed: true } });
		await alice.call("people.list", {});
		await alice.call("me.createCode", { id: id() });
		// A new cookie: whoever had copied the one from before the confirmation has nothing.
		expect(alice.cookies.get(mesh.sessionCookie)).not.toBe(before);
		const copied = createClient({ base: alice.base, headers: { cookie: `${mesh.sessionCookie}=${before}` } });
		await expect(copied("me.get", {})).rejects.toMatchObject({ status: 401 });
		expect((await olga.call("audit.list", { action: "session.passkey" })).items[0]).toMatchObject({ actor: "alice", result: "ok" });
	});

	test("and 'within 15 minutes' counts from the confirmation", async () => {
		const authenticator = new Authenticator();
		const alice = await enrolled(authenticator);
		mesh.time += 15 * MINUTE;
		const project = (await alice.call("projects.list", {})).items.find(each => each.name === "web-app")?.id ?? "";
		const bob = (await person("bob")).id;
		await expect(alice.call("projects.addPerson", { project, person: bob })).rejects.toMatchObject({ code: "fresh_sign_in" });
		await confirm(alice, authenticator);
		await alice.call("projects.addPerson", { project, person: bob });
	});

	test("a member needs none, and has none to register", async () => {
		const bob = await signIn("bob");
		expect(await bob.call("me.get", {})).toMatchObject({ rights: "member", passkeys: { required: false } });
		await bob.call("me.createCode", { id: id() });
		await expect(register(bob, new Authenticator())).rejects.toMatchObject({ code: "forbidden" });
		await expect(codeFor("bob")).rejects.toMatchObject({ code: "conflict" });
	});

	test("on a plain loopback relay, without the test's requirement, none is needed", async () => {
		mesh.requirePasskeys = false;
		await mesh.restart();
		moved();
		const alice = await signIn("alice");
		expect(await alice.call("me.get", {})).toMatchObject({ rights: "admin", passkeys: { required: false } });
		await alice.call("people.list", {});
	});
});

describe("the first passkey", () => {
	test("is never registered by a sign-in with GitHub alone", async () => {
		const alice = await signIn("alice");
		await expect(register(alice, new Authenticator())).rejects.toMatchObject(required);
		await expect(register(alice, new Authenticator(), { code: "guessed" })).rejects.toMatchObject(refused("not one made for you"));
	});

	test("is registered with the command line's link", async () => {
		const me = await register(olga, new Authenticator());
		expect(me).toMatchObject({ rights: "owner", passkeys: { confirmed: true, registered: 1 } });
		expect((await olga.call("me.passkeys", {})).items).toMatchObject([{ name: "laptop", here: true, rp_id: "localhost", synced: true }]);
	});

	test("or with a code an owner made, for that person only, once, within 15 minutes", async () => {
		await role("bob", "admin");
		const code = await codeFor("alice");
		const bob = await signIn("bob");
		await expect(register(bob, new Authenticator(), { code })).rejects.toMatchObject(refused());

		const alice = await signIn("alice");
		expect(await register(alice, new Authenticator(), { code })).toMatchObject({ rights: "admin", passkeys: { registered: 1 } });
		await expect(register(await signIn("alice"), new Authenticator(), { code })).rejects.toMatchObject(required);

		const late = await codeFor("bob");
		mesh.time += 15 * MINUTE;
		await expect(register(await signIn("bob"), new Authenticator(), { code: late })).rejects.toMatchObject(refused());
		expect((await olga.call("audit.list", { action: "people.createPasskeyCode" })).items).toHaveLength(2);
	});

	test("a code is for owners and admins without one, and ends when the role does", async () => {
		const code = await codeFor("alice");
		await role("alice", "member");
		await role("alice", "admin");
		await expect(register(await signIn("alice"), new Authenticator(), { code })).rejects.toMatchObject(refused());
		await register(await signIn("alice"), new Authenticator(), { code: await codeFor("alice") });
		await expect(codeFor("alice")).rejects.toMatchObject({ code: "conflict" });
	});

	test("further ones need one of them, confirmed", async () => {
		const first = new Authenticator();
		await enrolled(first);
		const alice = await signIn("alice");
		await expect(register(alice, new Authenticator(), { name: "phone" })).rejects.toMatchObject(required);
		await confirm(alice, first);
		await register(alice, new Authenticator(-8), { name: "phone" });
		expect((await alice.call("me.passkeys", {})).items.map(each => each.name)).toEqual(["laptop", "phone"]);
		// And the same credential is nobody's twice (step 26, §7.1).
		const asked = await alice.call("me.passkeyOptions", {});
		const made = new Authenticator().create(asked, await origin(alice));
		await alice.call("me.registerPasskey", { name: "key", ...made });
		const again = await alice.call("me.passkeyOptions", {});
		const client = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: again.challenge, origin: await origin(alice) })).toString("base64url");
		await expect(alice.call("me.registerPasskey", { name: "twice", ...made, client_data: client })).rejects.toMatchObject(refused("registered already"));
	});
});

describe("lost or taken away", () => {
	test("an owner removes a person's passkey, which ends their sessions", async () => {
		const authenticator = new Authenticator();
		const alice = await enrolled(authenticator);
		const person_ = (await person("alice")).id;
		const [passkey] = (await olga.call("people.passkeys", { person: person_ })).items;
		await olga.call("people.removePasskey", { person: person_, passkey: passkey.id });
		await expect(alice.call("me.get", {})).rejects.toMatchObject({ status: 401 });
		const after = await signIn("alice");
		await expect(confirm(after, authenticator)).rejects.toMatchObject({ code: "not_found" });
		expect((await olga.call("audit.list", { action: "people.removePasskey" })).items[0]).toMatchObject({ actor: "olga", target: "alice: laptop" });
	});

	test("removing one's own ends the other sessions", async () => {
		const first = new Authenticator();
		const alice = await enrolled(first);
		const other = await signIn("alice");
		await confirm(other, first);
		const [passkey] = (await alice.call("me.passkeys", {})).items;
		await alice.call("me.removePasskey", { passkey: passkey.id });
		await expect(other.call("me.get", {})).rejects.toMatchObject({ status: 401 });
		await alice.call("me.get", {});
	});

	test("the last owner always gets back in through the command line, and registers anew", async () => {
		const lost = new Authenticator();
		await register(olga, lost);
		const back = await new Browser(mesh).console("olga");
		expect(await back.call("me.get", {})).toMatchObject({ rights: "owner" });
		const [passkey] = (await back.call("me.passkeys", {})).items;
		await back.call("me.removePasskey", { passkey: passkey.id });
		await register(back, new Authenticator(), { name: "new laptop" });
	});

	test("removing a person drops their passkeys for good", async () => {
		await enrolled();
		const alice = await person("alice");
		await olga.call("people.remove", { person: alice.id, version: alice.version });
		await olga.call("people.restore", { person: alice.id, version: (await person("alice")).version });
		expect((await olga.call("people.passkeys", { person: alice.id })).items).toEqual([]);
	});
});

describe("the ceremonies", () => {
	test.each([-7, -8, -257] as Algorithm[])("register and confirm with algorithm %i", async alg => {
		const authenticator = new Authenticator(alg);
		await enrolled(authenticator);
		expect(await confirm(await signIn("alice"), authenticator)).toMatchObject({ rights: "admin" });
	});

	const other = "http://evil.example.org";
	const registration: [string, Fault, string][] = [
		["step 7: another type", { client: { type: "webauthn.get" } }, "another kind of request"],
		["step 8: another challenge", { client: { challenge: "AAAA" } }, "challenge"],
		["step 9: another origin", { client: { origin: other } }, "another address"],
		["step 10: inside a frame", { client: { crossOrigin: true } }, "frame"],
		["step 11: under another origin", { client: { topOrigin: other } }, "frame"],
		["step 13: CBOR with something after it", { object: bytes => Buffer.concat([bytes, Buffer.from([0])]) }, "malformed"],
		["step 13: CBOR not in its shortest form", { object: bytes => Buffer.concat([Buffer.from([0xb8, 0x03]), bytes.subarray(1)]) }, "shortest"],
		["step 13: a byte after the authenticator data", { authData: data => Buffer.concat([data, Buffer.from([0])]) }, "left over"],
		["step 14: another site", { rpId: "evil.example.org" }, "another site"],
		["step 15: nobody there", { flags: UV | 0x40 }, "nobody was there"],
		["step 16: the user not verified", { flags: UP | 0x40 }, "did not verify"],
		["step 17: backed up but not able to be", { flags: UP | UV | BS | 0x40 }, "backed up"],
		["step 19: no credential", { flags: UP | UV, authData: data => data.subarray(0, 37) }, "no credential"],
		["step 20: an algorithm not offered", { coseKey: key => new Map(key).set(3, -35) }, "not offered"],
		["step 20: a key that is no point of the curve", { coseKey: key => new Map(key).set(-3, Buffer.alloc(32, 1)) }, "not a key"],
		["step 21: an attestation not asked for", { attestation: { fmt: "fido-u2f", statement: new Map() } }, "not asked for"],
		["step 22: a self-attestation signed by another key", { attestation: "packed", otherKey: true }, "attestation signature"],
		["step 22: a certificate's attestation", { attestation: { fmt: "packed", statement: new Map<string, unknown>([["alg", -7], ["sig", Buffer.alloc(8)], ["x5c", Buffer.alloc(8)]]) } }, "own attestation"],
	];
	test.each(registration)("registration refuses, §7.1 %s", async (_, fault, why) => {
		await expect(register(olga, new Authenticator(), { fault })).rejects.toMatchObject(refused(why));
		expect((await olga.call("me.passkeys", {})).items).toEqual([]);
	});

	test("registration takes the credential's own attestation, which a browser may pass on", async () => {
		await register(olga, new Authenticator(), { fault: { attestation: "packed" } });
	});

	test("an id other than the one in the authenticator data is refused", async () => {
		const asked = await olga.call("me.passkeyOptions", {});
		const made = new Authenticator().create(asked, await origin(olga));
		await expect(olga.call("me.registerPasskey", { name: "x", ...made, credential_id: "AAAA" })).rejects.toMatchObject(refused("credential id"));
	});

	const assertion: [string, Fault, string][] = [
		["step 6: names another person", { userHandle: Buffer.from("somebody").toString("base64url") }, "another person"],
		["step 10: another type", { client: { type: "webauthn.create" } }, "another kind of request"],
		["step 11: another challenge", { client: { challenge: "AAAA" } }, "challenge"],
		["step 12: another origin", { client: { origin: other } }, "another address"],
		["step 13: inside a frame", { client: { crossOrigin: true } }, "frame"],
		["step 14: under another origin", { client: { topOrigin: other } }, "frame"],
		["step 15: another site", { rpId: "evil.example.org" }, "another site"],
		["step 16: nobody there", { flags: UV | BE | BS }, "nobody was there"],
		["step 17: the user not verified", { flags: UP | BE | BS }, "did not verify"],
		["step 18: backed up but not able to be", { flags: UP | UV | BS }, "backed up"],
		["step 19: no longer able to be backed up", { flags: UP | UV }, "backed up"],
		["step 21: signed by another key", { otherKey: true }, "signature is wrong"],
		["step 21: a signature changed", { signature: bytes => Buffer.concat([bytes.subarray(0, -1), Buffer.from([bytes[bytes.length - 1] ^ 1])]) }, "signature"],
		["step 21: a signature with something after it", { signature: bytes => Buffer.concat([bytes, Buffer.from([0])]) }, "signature"],
		["step 23: extensions that are not a map", { flags: UP | UV | BE | BS | 0x80, authData: data => Buffer.concat([data, Buffer.from([0])]) }, "not a map"],
	];
	test.each(assertion)("confirming refuses, §7.2 %s", async (_, fault, why) => {
		const authenticator = new Authenticator();
		await enrolled(authenticator);
		const alice = await signIn("alice");
		await expect(confirm(alice, authenticator, fault)).rejects.toMatchObject(refused(why));
		expect(await alice.call("me.get", {})).toMatchObject({ rights: "member" });
		expect((await olga.call("audit.list", { action: "session.passkey", result: "refused" })).items[0]).toMatchObject({ actor: "alice" });
	});

	test("§7.2 step 22: a counter that stays at zero is fine; one that has counted must go on", async () => {
		const counting = new Authenticator(-7, true);
		await enrolled(counting);
		await confirm(await signIn("alice"), counting);
		const alice = await signIn("alice");
		await expect(confirm(alice, counting, { count: 2 })).rejects.toMatchObject(refused("counter went back"));
		await expect(confirm(alice, counting, { count: 0 })).rejects.toMatchObject(refused("counter"));
		await confirm(alice, counting);

		const synced = new Authenticator(-8);
		await register(alice, synced, { name: "phone" });
		for (let i = 0; i < 2; i++) {
			const asked = await alice.call("session.passkeyOptions", {});
			await alice.call("session.passkey", synced.get(asked, await origin(alice)));
		}
	});

	test("§7.2 step 5: only a credential of this person", async () => {
		const hers = new Authenticator();
		await enrolled(hers);
		const theirs = new Authenticator();
		await register(olga, theirs);
		const alice = await signIn("alice");
		const asked = await alice.call("session.passkeyOptions", {});
		const made = theirs.get(await olga.call("session.passkeyOptions", {}), await origin(alice), { client: { challenge: asked.challenge } });
		await expect(alice.call("session.passkey", made)).rejects.toMatchObject(refused("not one of yours"));
	});

	test("a challenge works once, for the session it was given to, within five minutes", async () => {
		const authenticator = new Authenticator();
		await enrolled(authenticator);
		const alice = await signIn("alice");
		const answer = authenticator.get(await alice.call("session.passkeyOptions", {}), await origin(alice));
		const elsewhere = await signIn("alice");
		await expect(elsewhere.call("session.passkey", answer)).rejects.toMatchObject(refused("took too long or was used"));
		await alice.call("session.passkey", answer);
		await expect(alice.call("session.passkey", answer)).rejects.toMatchObject(refused("took too long or was used"));

		const late = authenticator.get(await alice.call("session.passkeyOptions", {}), await origin(alice));
		mesh.time += 5 * MINUTE;
		await expect(alice.call("session.passkey", late)).rejects.toMatchObject(refused("took too long"));
	});

	test("input over its size is refused before it is read", async () => {
		const long = "A".repeat(20_000);
		await expect(olga.call("me.registerPasskey", { name: "x", credential_id: "AAAA", client_data: long, attestation_object: "AAAA", transports: [] })).rejects.toMatchObject({ code: "bad_request" });
		await expect(olga.call("session.passkey", { credential_id: "AAAA", client_data: "AAAA", authenticator_data: long, signature: "AAAA" })).rejects.toMatchObject({ code: "bad_request" });
	});

	test("refused attempts cannot grow the audit log without end", async () => {
		const alice = await signIn("alice");
		for (let i = 0; i < 40; i++) await expect(register(alice, new Authenticator(), { code: "guessed" })).rejects.toBeInstanceOf(ApiError);
		const entries = (await olga.call("audit.list", { limit: 500 })).items.filter(entry => entry.result === "refused");
		expect(entries.length).toBeLessThanOrEqual(31);
	});
});

test("passkeys are for a name: https with a bare address in numbers has none, and a plain relay uses localhost", () => {
	expect(relyingParty(false, "https://mesh.example.org:8443", 1)).toEqual({ id: "mesh.example.org", origin: "https://mesh.example.org:8443" });
	expect([relyingParty(false, "https://203.0.113.5", 1), relyingParty(false, "https://[2001:db8::1]", 1), relyingParty(false, undefined, 1)]).toEqual([undefined, undefined, undefined]);
	expect(relyingParty(true, undefined, 7440)).toEqual({ id: "localhost", origin: "http://localhost:7440" });
});

test("after a restore passkeys keep working, removed ones stay removed, and the backup holds no secret of them", async () => {
	const kept = new Authenticator();
	const removed = new Authenticator(-8);
	const alice = await enrolled(kept);
	await register(alice, removed, { name: "old phone" });
	// A code open at the time of the backup is not in it.
	await role("bob", "admin");
	await codeFor("bob");
	const file = join(mesh.dir, "backup.db");
	await mesh.admin({ cmd: "backup", file });
	const phone = (await alice.call("me.passkeys", {})).items.find(each => each.name === "old phone");
	await alice.call("me.removePasskey", { passkey: phone?.id ?? "" });

	await mesh.relay.stop();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
	restoreBackup(mesh.dir, file);
	await mesh.boot();
	moved();
	olga = await new Browser(mesh).console("olga");
	await olga.call("github.check", {});
	const after = await signIn("alice");
	expect((await after.call("me.passkeys", {})).items.map(each => each.name)).toEqual(["laptop"]);
	expect(await confirm(after, kept)).toMatchObject({ rights: "admin" });
	const db = new Database(file, { readonly: true });
	expect(db.query("SELECT count(*) AS n FROM passkey_codes").get()).toEqual({ n: 0 });
	const keys = db.query<{ public_key: string }, []>("SELECT public_key FROM passkeys").all();
	db.close();
	for (const { public_key } of keys) expect(Object.keys(JSON.parse(public_key))).not.toContain("d");
});

test("another public address leaves the passkeys behind, says so, and the way out works", async () => {
	const authenticator = new Authenticator();
	await enrolled(authenticator);
	await mesh.relay.stop();
	const said: string[] = [];
	mesh.relay = await startRelay({
		dir: mesh.dir,
		host: "127.0.0.1",
		port: 0,
		now: () => mesh.time,
		behindProxy: true,
		publicUrl: "https://mesh.example.org",
		githubUrl: github.url,
		log: line => said.push(line),
	});
	expect(said.join("\n")).toContain("registered for another address than mesh.example.org");
	const proxied = { host: "mesh.example.org", "x-forwarded-for": "203.0.113.7", origin: "https://mesh.example.org" };
	const link = (await mesh.admin({ cmd: "console", name: "olga" })).message ?? "";
	const base = mesh.relay.url.replace(/^ws/, "http");
	const opened = await fetch(`${base}/api/v1/session`, { method: "POST", headers: { ...proxied, "content-type": "application/json" }, body: JSON.stringify({ token: link.split("=")[1] }) });
	const call = createClient({ base, headers: { ...proxied, cookie: opened.headers.get("set-cookie")?.split(";")[0] ?? "" } });
	const health = await call("health.get", {});
	expect(health.passkeys).toMatchObject({ required: true, origin: "https://mesh.example.org", elsewhere: 1 });
	expect(health.passkeys.without.map(each => each.name)).toEqual(["alice", "olga"]);
	const alice = (await call("people.list", {})).items.find(each => each.name === "alice")?.id ?? "";
	expect((await call("people.passkeys", { person: alice })).items).toMatchObject([{ here: false, rp_id: "localhost" }]);
	// A code for alice, as for somebody with none.
	expect((await call("people.createPasskeyCode", { id: id(), person: alice })).code).toBeString();
});

test("service keys and machines go on without any of it; making a key takes the passkey", async () => {
	const authenticator = new Authenticator();
	const alice = await enrolled(authenticator);
	const { secret } = await alice.call("keys.create", { id: id(), name: "script", scopes: ["people:read"] });
	const key = createClient({ base: alice.base, headers: { authorization: `Bearer ${secret}` } });
	await key("people.list", {});
	const bare = await signIn("alice");
	await expect(bare.call("keys.create", { id: id(), name: "other", scopes: ["people:read"] })).rejects.toMatchObject(required);
	// Her sessions without a passkey take nothing from her machines.
	const machine = await mesh.open(await mesh.device("alice"));
	await machine.sync();
});
