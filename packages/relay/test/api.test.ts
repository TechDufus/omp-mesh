/**
 * Every operation of the table, asked for by every kind of caller on every kind of target over HTTP. What is expected
 * is written here, not read from the table, so that a rule changed there fails here, and so does a new operation.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { ApiError, type Call, createClient, type Input, OPERATION_IDS, type OperationId, operations, type Role, SCOPES } from "@omp-mesh/api";
import { newSecret, sha256 } from "@omp-mesh/protocol";
import { Mesh } from "./harness";

// The `bare` ones signed in with GitHub and have not confirmed with a passkey.
const CALLERS = ["stranger", "member", "bare-admin", "bare-owner", "key", "admin", "owner"] as const;
type CallerKind = (typeof CALLERS)[number];
const TARGETS = ["member", "admin", "owner"] as const;
type TargetKind = (typeof TARGETS)[number];

interface Target {
	person: string;
	machine: string;
	/** A key this person made; members make none. */
	key?: string;
}

interface Rule {
	/** The least that may do it. */
	who: "anyone" | "member" | "admin" | "owner";
	/** A service key with every scope may. */
	key: boolean;
	/** It is done to a person, so it is tried on each kind of target. */
	on?: "person" | "machine" | "key";
	/** One's own, but of an owner or admin it takes a confirmation. */
	confirmed?: true;
}

/** Ids that name nothing, so that what is allowed changes nothing: the answer is then `not_found`. */
const NOBODY = "00000000-0000-4000-8000-000000000000";
/** A version nothing has: an allowed change is refused for that, and changes nothing. */
const STALE = 999_999;

let mesh: Mesh;
let base: string;
let origin: string;
const calls = {} as Record<CallerKind, Call>;
/** The ids of the three people who call. */
const callers = {} as Record<TargetKind, string>;
const targets = {} as Record<TargetKind, Target>;
let webApp: string;

const id = () => crypto.randomUUID();
const APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
let serial = 0;
const fresh = (prefix: string) => `${prefix}-${++serial}`;

/** An https public address, so that owners and admins need a passkey; requests reach the relay as through its name. */
const PUBLIC = { host: "mesh.example.org", origin: "https://mesh.example.org" };

/** A session as the owner link or a sign-in with GitHub would make it, written straight in. */
function signIn(personId: string, via: "link" | "github" = "link"): string {
	const token = newSecret();
	const db = new Database(join(mesh.dir, "relay.db"));
	db.query("INSERT INTO sessions(hash, id, member_id, created_at, seen_at, via) VALUES(?, ?, ?, ?, ?, ?)").run(sha256(token), id(), personId, mesh.time, mesh.time, via);
	db.close();
	return token;
}

const withSession = (token: string): Call => createClient({ base, headers: { ...PUBLIC, cookie: `__Host-${mesh.sessionCookie}=${token}` } });

/** The people who call without having confirmed. */
const bare = {} as Record<"bare-admin" | "bare-owner", string>;

async function addPerson(name: string, role: Role): Promise<string> {
	await mesh.admin({ cmd: "member-add", name, projects: ["web-app"] });
	if (role !== "member") await mesh.admin({ cmd: "member-role", name, role });
	const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
	const row = db.query<{ id: string }, [string]>("SELECT id FROM members WHERE name = ?").get(name);
	db.close();
	if (!row) throw new Error(`${name} was not added`);
	return row.id;
}

beforeAll(async () => {
	mesh = await Mesh.team();
	mesh.publicUrl = PUBLIC.origin;
	await mesh.restart();
	base = mesh.relay.url.replace(/^ws/, "http");
	bare["bare-admin"] = await addPerson("bea", "admin");
	bare["bare-owner"] = await addPerson("oda", "owner");
	// Somebody stays owner whatever the walk does.
	await addPerson("olga", "owner");
	for (const role of TARGETS) {
		const caller = { member: "mia", admin: "ada", owner: "otto" }[role];
		callers[role] = await addPerson(caller, role);
		calls[role] = withSession(signIn(callers[role]));
		// The targets are other people than the callers, so that "themselves" is tried apart.
		const person = await addPerson(`target-${role}`, role);
		targets[role] = { person, machine: (await mesh.device(`target-${role}`)).id };
	}
	calls.stranger = createClient({ base, headers: PUBLIC });
	const made = await calls.owner("keys.create", { id: id(), name: "walker", scopes: [...SCOPES] });
	calls.key = createClient({ base, headers: { ...PUBLIC, authorization: `Bearer ${made.secret}` } });
	const projects = await calls.owner("projects.list", {});
	webApp = projects.items.find(project => project.name === "web-app")?.id ?? "";
}, 30_000);

// Some operations sign browsers out, and a minute between steps keeps the walk under the limits for strangers.
beforeEach(() => {
	mesh.time += 60_000;
	for (const role of TARGETS) calls[role] = withSession(signIn(callers[role]));
	for (const [kind, person] of Object.entries(bare)) calls[kind as keyof typeof bare] = withSession(signIn(person, "github"));
});

afterAll(() => mesh.stop());

const RULES: { [K in OperationId]: Rule & { input: (target: Target) => Input<K> } } = {
	"session.open": { who: "anyone", key: true, input: () => ({ token: newSecret() }) },
	"session.options": { who: "anyone", key: true, input: () => ({}) },
	"session.visit": { who: "anyone", key: true, input: () => ({}) },
	"session.github": { who: "anyone", key: true, input: () => ({}) },
	"me.sessions": { who: "member", key: false, input: () => ({}) },
	"me.endSession": { who: "member", key: false, input: () => ({ session: NOBODY }) },
	"me.linkGithub": { who: "member", key: false, confirmed: true, input: () => ({}) },
	"me.deliveries": { who: "member", key: false, input: () => ({}) },
	"me.releaseDelivery": { who: "member", key: false, input: () => ({ delivery: NOBODY }) },
	"me.cancelDelivery": { who: "member", key: false, input: () => ({ delivery: NOBODY }) },
	// Ending every other session would sign out the other callers; a stranger to the walk asks for these.
	"me.endOtherSessions": { who: "member", key: false, input: () => ({}) },
	"sessions.endAll": { who: "owner", key: false, input: () => ({}) },
	"people.linkGithub": { who: "owner", key: false, input: () => ({ person: targets.member.person, login: "kim", version: STALE }) },
	"people.unlinkGithub": { who: "owner", key: false, input: () => ({ person: targets.member.person, version: STALE }) },
	"people.setInvitationEnd": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, version: STALE }) },
	"invitations.list": { who: "admin", key: true, input: () => ({}) },
	"invitations.lookup": { who: "admin", key: true, input: () => ({ login: "kim" }) },
	"invitations.create": { who: "admin", key: true, input: () => ({ id: id(), login: "kim" }) },
	"invitations.withdraw": { who: "admin", key: true, input: () => ({ invitation: NOBODY }) },
	"github.get": { who: "owner", key: false, input: () => ({}) },
	"github.setup": { who: "owner", key: false, input: () => ({ who: "invited" }) },
	"github.configure": { who: "owner", key: false, input: () => ({ who: "invited", client_id: "Iv1", client_secret: "x", private_key: APP_KEY }) },
	"github.update": { who: "owner", key: false, input: () => ({ who: "invited" }) },
	"github.check": { who: "owner", key: false, input: () => ({}) },
	"github.disconnect": { who: "owner", key: false, input: () => ({}) },
	"session.close": { who: "member", key: false, input: () => ({}) },
	"session.passkeyOptions": { who: "member", key: false, input: () => ({}) },
	"session.passkey": { who: "member", key: false, input: () => ({ credential_id: "AA", client_data: "AA", authenticator_data: "AA", signature: "AA" }) },
	"me.passkeys": { who: "member", key: false, input: () => ({}) },
	// Members have none to register, and an unconfirmed owner or admin needs a code.
	"me.passkeyOptions": { who: "admin", key: false, input: () => ({}) },
	"me.registerPasskey": { who: "admin", key: false, input: () => ({ name: "walked", credential_id: "AA", client_data: "AA", attestation_object: "AA", transports: [] }) },
	"me.removePasskey": { who: "member", key: false, confirmed: true, input: () => ({ passkey: NOBODY }) },
	"people.passkeys": { who: "owner", key: false, input: () => ({ person: targets.admin.person }) },
	"people.createPasskeyCode": { who: "owner", key: false, input: () => ({ id: id(), person: targets.member.person }) },
	"people.removePasskey": { who: "owner", key: false, input: () => ({ person: targets.admin.person, passkey: NOBODY }) },
	"me.get": { who: "member", key: false, input: () => ({}) },
	"me.access": { who: "member", key: false, input: () => ({}) },
	"me.machines": { who: "member", key: false, input: () => ({}) },
	"me.removeMachine": { who: "member", key: false, input: () => ({ machine: NOBODY }) },
	"me.createCode": { who: "member", key: false, confirmed: true, input: () => ({ id: id() }) },
	"me.metrics": { who: "member", key: false, input: () => ({}) },
	"people.metrics": { who: "admin", key: true, input: () => ({ person: targets.owner.person }) },
	// Allowed, it deletes what was never recorded.
	"people.deleteMetrics": { who: "owner", key: false, input: () => ({ person: targets.member.person }) },
	"teams.metrics": { who: "admin", key: true, input: () => ({ team: NOBODY }) },
	"projects.metrics": { who: "admin", key: true, input: () => ({ project: webApp }) },
	"metrics.people": { who: "admin", key: true, input: () => ({}) },
	"metrics.teams": { who: "admin", key: true, input: () => ({}) },
	"metrics.projects": { who: "admin", key: true, input: () => ({}) },
	"metrics.relay": { who: "admin", key: true, input: () => ({}) },
	"people.list": { who: "admin", key: true, input: () => ({}) },
	"people.get": { who: "admin", key: true, input: () => ({ person: targets.member.person }) },
	"people.create": { who: "admin", key: true, input: () => ({ id: id(), name: fresh("new") }) },
	"people.rename": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, name: fresh("renamed"), version: STALE }) },
	"people.setRole": { who: "owner", key: false, input: () => ({ person: targets.member.person, role: "admin", version: STALE }) },
	"people.suspend": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, version: STALE }) },
	"people.unsuspend": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, version: STALE }) },
	"people.remove": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, version: STALE }) },
	"people.restore": { who: "admin", key: true, on: "person", input: t => ({ person: t.person, version: STALE }) },
	"people.access": { who: "admin", key: true, input: () => ({ person: targets.owner.person }) },
	"people.machines": { who: "admin", key: true, input: () => ({ person: targets.owner.person }) },
	"teams.list": { who: "admin", key: true, input: () => ({}) },
	"teams.get": { who: "admin", key: true, input: () => ({ team: NOBODY }) },
	"teams.create": { who: "admin", key: true, input: () => ({ id: id(), name: fresh("team") }) },
	"teams.rename": { who: "admin", key: true, input: () => ({ team: NOBODY, name: "other", version: STALE }) },
	"teams.delete": { who: "admin", key: true, input: () => ({ team: NOBODY, version: STALE }) },
	"teams.addMember": { who: "admin", key: true, on: "person", input: t => ({ team: NOBODY, person: t.person }) },
	"teams.removeMember": { who: "admin", key: true, on: "person", input: t => ({ team: NOBODY, person: t.person, version: STALE }) },
	"teams.addProject": { who: "admin", key: true, input: () => ({ team: NOBODY, project: webApp }) },
	"teams.removeProject": { who: "admin", key: true, input: () => ({ team: NOBODY, project: webApp, version: STALE }) },
	"projects.list": { who: "member", key: true, input: () => ({}) },
	"projects.get": { who: "member", key: true, input: () => ({ project: webApp }) },
	"projects.access": { who: "member", key: true, input: () => ({ project: webApp }) },
	"projects.presence": { who: "member", key: true, input: () => ({ project: webApp }) },
	"projects.create": { who: "admin", key: true, input: () => ({ id: id(), name: fresh("proj"), repositories: ["github.com/acme/walk"] }) },
	"projects.update": { who: "admin", key: true, input: () => ({ project: webApp, hidden: true, version: STALE }) },
	"projects.delete": { who: "admin", key: true, input: () => ({ project: webApp, version: STALE }) },
	"projects.addRepositories": { who: "admin", key: true, input: () => ({ project: NOBODY, repositories: ["github.com/acme/more"] }) },
	"projects.removeRepository": { who: "admin", key: true, input: () => ({ project: NOBODY, repository: "github.com/acme/more", version: STALE }) },
	"projects.addPerson": { who: "admin", key: true, on: "person", input: t => ({ project: NOBODY, person: t.person }) },
	"projects.removePerson": { who: "admin", key: true, on: "person", input: t => ({ project: NOBODY, person: t.person, version: STALE }) },
	"machines.list": { who: "admin", key: true, input: () => ({}) },
	"machines.get": { who: "admin", key: true, input: () => ({ machine: targets.owner.machine }) },
	"machines.remove": { who: "admin", key: true, on: "machine", input: t => ({ machine: t.machine }) },
	"deliveries.list": { who: "admin", key: true, input: () => ({}) },
	"keys.list": { who: "admin", key: false, input: () => ({}) },
	"keys.create": { who: "admin", key: false, input: () => ({ id: id(), name: "made in the walk", scopes: ["audit:read"] }) },
	// Members make no keys, so for them the admin's stands in: it is the maker that counts.
	"keys.rotate": { who: "admin", key: false, on: "key", input: t => ({ key: t.key ?? NOBODY }) },
	"keys.revoke": { who: "admin", key: false, on: "key", input: t => ({ key: t.key ?? NOBODY }) },
	"audit.list": { who: "admin", key: true, input: () => ({ limit: 5 }) },
	"audit.export": { who: "admin", key: true, input: () => ({}) },
	"health.get": { who: "admin", key: true, input: () => ({}) },
	"health.checkUpdate": { who: "admin", key: false, input: () => ({}) },
	"settings.get": { who: "admin", key: false, input: () => ({}) },
	"settings.update": { who: "owner", key: false, input: () => ({ metrics: "groups", version: STALE }) },
	"backups.list": { who: "owner", key: false, input: () => ({}) },
	"backups.create": { who: "owner", key: false, input: () => ({}) },
};

type Verdict = "allowed" | "unauthorized" | "forbidden";

function expected(rule: Rule, caller: CallerKind, target: TargetKind | undefined): Verdict {
	if (rule.who === "anyone") return "allowed";
	if (caller === "stranger") return "unauthorized";
	// Whatever their role, until confirmed they are members, and a fresh confirmation is what they lack.
	if (caller === "bare-admin" || caller === "bare-owner") return rule.who === "member" && !rule.confirmed ? "allowed" : "forbidden";
	// What concerns an admin or owner is an owner's business; a key ranks below an admin.
	const guarded = rule.on !== undefined && target !== undefined && target !== "member";
	if (caller === "key") return !rule.key || rule.who === "owner" || guarded ? "forbidden" : "allowed";
	const rank = { member: 0, admin: 1, owner: 2 };
	if (rank[caller] < rank[rule.who]) return "forbidden";
	// Admins take over and end each other's keys, never an owner's.
	if (guarded && caller === "admin" && !(rule.on === "key" && target === "admin")) return "forbidden";
	return "allowed";
}

async function verdict(operation: OperationId, caller: CallerKind, input: unknown): Promise<string> {
	try {
		await calls[caller](operation, input as never);
		return "allowed";
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
		if (error.status === 401) return "unauthorized";
		// A ceremony that does not check out is past the rules of who may hold one.
		if (error.status === 403 && error.code !== "passkey_refused") return "forbidden";
		if (error.code === "passkey_refused") return "allowed";
		// Past the rules: what remains is the state of the directory, never a bad request or a failure.
		return [404, 409, 412].includes(error.status) ? "allowed" : `${error.status} ${error.code}: ${error.message}`;
	}
}

const idOf = async (role: "member" | "admin" | "owner"): Promise<string> => (await calls[role]("me.get", {})).id;

test("the walk covers every operation of the table", () => {
	expect(Object.keys(RULES).sort()).toEqual([...OPERATION_IDS].sort());
});

test("an owner or admin who has not confirmed is told so", async () => {
	for (const caller of ["bare-admin", "bare-owner"] as const) {
		await expect(calls[caller]("people.list", {})).rejects.toMatchObject({ code: "passkey_required" });
		expect(await calls[caller]("me.get", {})).toMatchObject({ rights: "member", passkeys: { required: true, confirmed: false } });
	}
	expect(await calls.owner("me.get", {})).toMatchObject({ rights: "owner", passkeys: { required: true, confirmed: true } });
});

test("without signing in there is only the sign-in itself and the one-time link", async () => {
	expect(OPERATION_IDS.filter(each => operations[each].role === "anyone").sort()).toEqual(["session.github", "session.open", "session.options", "session.visit"]);
	// Whatever else is asked, with whatever input, the answer is the same: nothing about what exists.
	for (const operation of OPERATION_IDS) {
		if (operations[operation].role === "anyone") continue;
		const [known, unknown] = await Promise.all(
			[RULES[operation].input(targets.admin), {}].map(input => calls.stranger(operation, input as never).then(() => "answered", error => (error as ApiError).status)),
		);
		// An input the path cannot be made of is no other answer.
		expect([operation, known, unknown]).toEqual([operation, 401, 401]);
	}
});

describe("who may do what, to whom", () => {
	test.each(OPERATION_IDS)(
		"%s",
		async operation => {
			const rule = RULES[operation];
			// Fresh keys: an owner who rotated one in an earlier walk would have made it theirs.
			if (rule.on === "key") {
				for (const role of ["admin", "owner"] as const) {
					const made = await withSession(signIn(targets[role].person))("keys.create", { id: id(), name: `${role} key`, scopes: ["people:read"] });
					targets[role].key = made.key.id;
				}
			}
			const got: string[] = [];
			const want: string[] = [];
			for (const target of rule.on ? TARGETS : [undefined]) {
				for (const caller of CALLERS) {
					const input = rule.input(targets[target ?? "member"]);
					// A link that was never made signs nobody in, whoever tries it.
					const verdictWanted = operation === "session.open" ? "unauthorized" : expected(rule, caller, target);
					// There is no key of a member's to act on.
					if (rule.on === "key" && target === "member") continue;
					got.push(`${caller} on ${target}: ${await verdict(operation, caller, input)}`);
					want.push(`${caller} on ${target}: ${verdictWanted}`);
				}
			}
			expect(got).toEqual(want);
		},
		15_000,
	);
});

test("an admin may act on themselves where they may not on another admin", async () => {
	const admin = await idOf("admin");
	await expect(calls.admin("teams.addMember", { team: NOBODY, person: admin })).rejects.toMatchObject({ status: 404 });
	await expect(calls.admin("teams.addMember", { team: NOBODY, person: targets.admin.person })).rejects.toMatchObject({ status: 403 });
});

test("no answer and no export carries the text of a message", async () => {
	const sender = await mesh.open(await mesh.device("alice"));
	await sender.say({ to: "bob@web-app", project: "web-app", body: "the combination is 4-8-15" });
	for (const operation of OPERATION_IDS) {
		if (operations[operation].method !== "GET") continue;
		const answer = await calls.owner(operation, RULES[operation].input(targets.member) as never).catch(error => String(error));
		expect(JSON.stringify(answer)).not.toContain("4-8-15");
	}
	expect((await calls.owner("deliveries.list", {})).items[0]).toMatchObject({ to: "bob@web-app", state: "pending", size_kib: 1 });
});
