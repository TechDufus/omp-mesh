#!/usr/bin/env bun
/**
 * Fills an empty data directory with a small invented company, for trying the console:
 * `bun packages/relay/src/seed-demo.ts <dir>`, then `omp-mesh-relay serve --dir <dir> …` and `console --dir <dir>`.
 * The directory is made by the relay's own operations, and ninety days of numbers by its own meter (`seed-usage.ts`).
 *
 * `bun packages/relay/src/seed-demo.ts <dir> --live ws://127.0.0.1:8765` then keeps some of those people connected to the
 * relay serving <dir>, their numbers moving, until it is stopped, and serves the invented GitHub the directory signs in
 * with. Serve the relay with `--github-url http://127.0.0.1:8766` to sign in through it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Input, OperationId, Output, Role } from "@omp-mesh/api";
import { DAY, exportKey, generateKey, HEARTBEAT_MS, HOUR, importKey, MINUTE, newNonce, parseRelayFrame, PROTO, sha256, signStatement, type UsageBatch } from "@omp-mesh/protocol";
import type { Caller, Env } from "./api/context";
import { dispatch } from "./api/dispatch";
import { readConfig } from "./github/config";
import { GithubSignIn } from "./github/service";
import { Hub } from "./hub";
import { Passkeys, relyingParty } from "./passkey/policy";
import { type InventedGithub, startGithub } from "./seed-github";
import { DEMO_DAYS, inventedWork, type SeedMachine, seedUsage } from "./seed-usage";
import { KEY_FILE } from "./store/backup";
import { dateOf } from "./store/days";
import { DB_FILE, prepareDir, Store } from "./store/db";
import { audit, createDevice } from "./store/directory";
import { UpdateChecker } from "./updates";

const PEOPLE: [name: string, role: Role, machines: string[]][] = [
	["alice", "owner", ["laptop", "desk"]],
	["bob", "admin", ["laptop"]],
	["carol", "admin", ["workstation"]],
	["dave", "member", ["laptop", "tower"]],
	["erin", "member", ["laptop"]],
	["frank", "member", ["desk"]],
	["grace", "member", ["laptop", "server"]],
	["heidi", "member", ["laptop"]],
	["ivan", "member", ["desk"]],
	["judy", "member", ["laptop"]],
	["niaj", "member", []],
	["olivia", "member", ["laptop"]],
];

const PROJECTS: [name: string, repositories: string[], hidden: boolean, people: string[]][] = [
	["web-app", ["github.com/acme/web-app", "github.com/acme/web-components"], false, ["judy"]],
	["api", ["github.com/acme/api"], false, ["alice"]],
	["mobile", ["github.com/acme/ios", "github.com/acme/android"], true, []],
	["billing", ["github.com/acme/billing"], true, ["carol", "erin"]],
	["data-pipeline", ["github.com/acme/pipeline"], true, ["dave"]],
	["infra", ["github.com/acme/infra"], true, []],
	["docs", ["github.com/acme/docs"], false, ["olivia", "niaj"]],
];

const TEAMS: [name: string, people: string[], projects: string[]][] = [
	["platform", ["bob", "dave", "grace"], ["api", "infra", "data-pipeline"]],
	["web", ["alice", "erin", "frank"], ["web-app", "api"]],
	["apps", ["carol", "heidi", "ivan"], ["mobile", "web-app"]],
	["data", ["grace", "judy"], ["data-pipeline", "billing"]],
];

/** Where `--live` serves the invented GitHub unless `--github-port` says otherwise, and where the relay is reached. */
const GITHUB_PORT = "8766";
const RELAY_ORIGINS = ["http://127.0.0.1:8765", "http://localhost:8765"];

/** Who has linked their account of the invented GitHub. frank has since left acme, so the first comparison suspends him. */
const LINKED = ["alice", "bob", "carol", "dave", "erin", "frank", "grace"];

/** The private keys of the invented machines, so that `--live` can speak as them. Of no value outside the demo. */
const DEMO_KEYS = "demo-machines.json";

interface DemoMachine {
	person: string;
	machine: string;
	device: string;
	key: string;
}

/** Who `--live` keeps connected, on which machine and project, and on which issue of which repository. */
const LIVE: [person: string, machine: string, project: string, repository: string, issue: number | undefined, state: "idle" | "busy"][] = [
	["alice", "laptop", "web-app", "github.com/acme/web-app", 17, "busy"],
	["bob", "laptop", "api", "github.com/acme/api", 42, "idle"],
	["dave", "laptop", "api", "github.com/acme/api", 42, "busy"],
	["erin", "laptop", "web-app", "github.com/acme/web-components", undefined, "idle"],
	["grace", "laptop", "data-pipeline", "github.com/acme/pipeline", 8, "busy"],
	["heidi", "laptop", "mobile", "github.com/acme/ios", 23, "idle"],
];

/** One conversation that stays connected: it says what it is doing every heartbeat, and comes back after a restart. */
function stayConnected(url: string, relayKey: string, device: DemoMachine, [, , project, repository, issue, state]: (typeof LIVE)[number]): void {
	const key = importKey(device.key);
	const instance = crypto.randomUUID();
	const agentKey = newNonce();
	// One batch at a time, sent again until the relay has it.
	let seq = 0;
	let unconfirmed: UsageBatch | undefined;
	const connect = () => {
		const ws = new WebSocket(`${url}/v1/connect`);
		const nonce = newNonce();
		let beat: ReturnType<typeof setInterval> | undefined;
		let wanted = false;
		const report = () => {
			ws.send(JSON.stringify({ t: "status", state, branch: issue ? `issue-${issue}` : "main", issue: issue ? { repo: repository, number: issue } : undefined, typed_ago_s: 30 }));
			if (!wanted) return;
			// A prompt or two about every half hour: a demo left running must not dwarf the days before it.
			if (!unconfirmed && (state !== "busy" || Math.random() > HEARTBEAT_MS / 1_800_000)) return;
			unconfirmed ??= { t: "usage", instance, seq: ++seq, age_s: 0, projects: [project], omp: "19.8.11", plugin: "0.2.0", system: "linux", ...inventedWork(Math.random, 1.5, ["anthropic/claude-sonnet-4-5", "openai/gpt-5"]) };
			ws.send(JSON.stringify(unconfirmed));
		};
		ws.onopen = () => ws.send(JSON.stringify({ t: "hi", proto: PROTO, nonce }));
		ws.onmessage = event => {
			const frame = parseRelayFrame(String(event.data));
			if (frame.t === "challenge") {
				const projects = [project];
				const sig = signStatement(key, ["hello", relayKey, nonce, frame.nonce, device.device, instance, agentKey, projects, false]);
				ws.send(JSON.stringify({ t: "hello", device: device.device, instance, agent_key: agentKey, projects, opened: false, sig }));
			} else if (frame.t === "welcome") {
				console.log(`${frame.address} is connected on ${project}`);
				wanted = frame.usage !== undefined;
				report();
				clearInterval(beat);
				beat = setInterval(report, HEARTBEAT_MS);
			} else if (frame.t === "usage_ok") {
				if (unconfirmed?.seq === frame.seq) unconfirmed = undefined;
			} else if (frame.t === "error") {
				console.error(`${device.person}: the relay said ${frame.code}`);
			}
		};
		ws.onclose = () => {
			clearInterval(beat);
			setTimeout(connect, 3000);
		};
	};
	connect();
}

/** The invented GitHub as the directory was set up with: its app, installed on acme and, first, on a stranger's. */
function serveGithub(dir: string, url: string): InventedGithub | undefined {
	const config = readConfig(dir);
	if (!config?.server.startsWith("http://127.0.0.1:")) return undefined;
	const github = startGithub({ port: Number(new URL(config.server).port) });
	const relay = new URL(url.replace(/^ws/, "http"));
	const { owner, public: _, ...app } = config.app;
	const made = github.createApp({
		...app,
		client_secret: config.client_secret,
		private_key: config.private_key,
		owner: { login: owner.login, id: 9001, type: "Organization" },
		public: true,
		members: true,
		callbacks: [`${relay.origin}/github/callback`, `http://localhost:${relay.port}/github/callback`],
	});
	github.install(made, "example-labs");
	github.install(made, "acme");
	return github;
}

function live(dir: string, url: string): void {
	const file = join(dir, DEMO_KEYS);
	if (!existsSync(file)) throw new Error(`${dir} has no demo machines; seed a new directory with this script first`);
	const machines: DemoMachine[] = JSON.parse(readFileSync(file, "utf8"));
	const relayKey = importKey(readFileSync(join(dir, KEY_FILE), "utf8")).publicKey;
	for (const each of LIVE) {
		const [person, machine] = each;
		const device = machines.find(item => item.person === person && item.machine === machine);
		if (!device) throw new Error(`the demo has no machine ${machine} of ${person}`);
		stayConnected(url, relayKey, device, each);
	}
	const github = serveGithub(dir, url);
	if (github) console.log(`invented GitHub at ${github.url}`);
}

async function seed(dir: string, githubPort: number): Promise<void> {
	prepareDir(dir);
	if (existsSync(join(dir, DB_FILE))) throw new Error(`${dir} already holds a relay; name an empty directory`);
	// The people and projects were there before the first number.
	let time = Date.now() - (DEMO_DAYS + 2) * DAY;
	// First: a port in use must stop the seeding before anything is written.
	const github = startGithub({ port: githubPort, now: () => time });
	const store = Store.open(dir, () => time);
	const key = generateKey();
	await Bun.write(join(dir, KEY_FILE), exportKey(key), { mode: 0o600 });
	const hub = new Hub(dir, store, key, () => {}, github.url);
	// Chooses this machine's time zone, which the days of the numbers are in.
	hub.start();
	const db = store.db;
	// The demo's relay is a plain loopback one, where passkeys are optional.
	const passkeys = new Passkeys(false, relyingParty(true, undefined, 8765));
	const signIn = new GithubSignIn({ hub, dir, origins: RELAY_ORIGINS, passkeys, log: line => console.log(line) });
	const updates = new UpdateChecker({ db, now: () => store.now(), log: () => {}, disabled: true });
	const env: Env = { hub, dir, startedAt: time, codeUrl: "ws://127.0.0.1:8765", github: signIn, passkeys, updates };
	const later = (ms: number) => {
		time += ms;
	};
	const run = async <K extends OperationId>(caller: Caller, id: K, input: Input<K>): Promise<Output<K>> => (await dispatch(env, caller, id, input)).output;
	const cli: Caller = { kind: "cli" };

	const ids = new Map<string, string>();
	const projectIds = new Map<string, string>();
	const known = (map: Map<string, string>, name: string): string => {
		const found = map.get(name);
		if (!found) throw new Error(`the demo names ${name} before making it`);
		return found;
	};

	for (const [name, role] of PEOPLE) {
		const person = await run(cli, "people.create", { id: crypto.randomUUID(), name });
		ids.set(name, person.id);
		if (role !== "member") await run(cli, "people.setRole", { person: person.id, role, version: person.version });
		later(7 * MINUTE);
	}
	for (const [name, repositories, hidden, people] of PROJECTS) {
		const project = await run(cli, "projects.create", { id: crypto.randomUUID(), name, repositories, hidden });
		projectIds.set(name, project.id);
		for (const person of people) await run(cli, "projects.addPerson", { project: project.id, person: known(ids, person) });
		later(HOUR);
	}
	for (const [name, people, projects] of TEAMS) {
		const team = await run(cli, "teams.create", { id: crypto.randomUUID(), name });
		for (const person of people) await run(cli, "teams.addMember", { team: team.id, person: known(ids, person) });
		for (const project of projects) await run(cli, "teams.addProject", { team: team.id, project: known(projectIds, project) });
		later(3 * HOUR);
	}

	const machines: (SeedMachine & { id: string; handle: string })[] = [];
	const demo: DemoMachine[] = [];
	for (const [name, , names] of PEOPLE) {
		for (const [i, machine] of names.entries()) {
			const member = known(ids, name);
			const pair = generateKey();
			const device = store.tx(now => {
				const made = createDevice(db, member, machine, pair.publicKey, { made_by: null, via_session: 0 }, now);
				audit(db, now, made.id, "enroll", made.id, { person: member });
				return made;
			});
			demo.push({ person: name, machine, device: device.id, key: exportKey(pair) });
			// A second machine nobody has vouched for yet, so that the console has one to show.
			if (i > 0 && name !== "grace") db.query("UPDATE devices SET vouched = 1 WHERE id = ?").run(device.id);
			const agent = crypto.randomUUID();
			db.query("INSERT INTO agents(id, device_id, member_id, agent_key, handle, instance, online, offline_at, opened_at, last_seen_at) VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?, ?)").run(
				agent,
				device.id,
				member,
				sha256(agent),
				`${device.name}.1`,
				crypto.randomUUID(),
				time,
				time,
				Date.now() - DAY,
			);
			db.query("UPDATE devices SET next_handle = 2 WHERE id = ?").run(device.id);
			machines.push({ person: name, id: agent, handle: `${name}@${device.name}.1`, memberId: member, deviceId: device.id, agentId: agent });
			later(20 * MINUTE);
		}
	}

	seedUsage(hub, machines, at => {
		time = at;
	});

	// Deliveries over the last ten days: only who, when and what became of them; their text is long erased.
	time = Date.now() - 10 * DAY;
	const states = ["recorded", "recorded", "answered", "recorded", "answered", "expired", "refused", "recorded", "unconfirmed", "answered"] as const;
	const exchanges: [from: string, to: string, project: string][] = [
		["dave", "bob", "api"],
		["alice", "erin", "web-app"],
		["heidi", "carol", "mobile"],
		["frank", "alice", "api"],
		["grace", "dave", "data-pipeline"],
		["judy", "grace", "billing"],
		["erin", "frank", "web-app"],
		["ivan", "heidi", "web-app"],
		["bob", "grace", "infra"],
		["olivia", "judy", "web-app"],
	];
	const step = Math.floor((10 * DAY - 2 * HOUR) / 140);
	for (let i = 0; i < 140; i++) {
		later(step);
		const [from, to, project] = exchanges[(i * 7) % exchanges.length];
		const sender = machines.find(machine => machine.person === from);
		if (!sender) continue;
		const envelope = crypto.randomUUID();
		const state = states[(i * 3) % states.length];
		const open = i >= 137;
		const device = db.query<{ device_id: string }, [string]>("SELECT device_id FROM agents WHERE id = ?").get(sender.id)?.device_id ?? "";
		db.query(
			`INSERT INTO envelopes(id, from_member, from_agent, from_device, from_address, from_project, on_project, kind, to_text, project, body, hops, sent_at, sig, fingerprint, accepted_at, expires_at)
			 VALUES(?, ?, ?, ?, ?, ?, 1, 'message', ?, ?, '', 0, ?, '', '', ?, ?)`,
		).run(envelope, known(ids, from), sender.id, device, sender.handle, project, `${to}@${project}`, project, time, time, time + DAY);
		db.query("INSERT INTO deliveries(envelope_id, from_member, from_agent, bytes, to_member, anyone, project_id, state, expires_at) VALUES(?, ?, ?, ?, ?, 0, ?, ?, ?)").run(
			envelope,
			known(ids, from),
			sender.id,
			200 + ((i * 1777) % 9000),
			known(ids, to),
			known(projectIds, project),
			open ? "held" : state,
			time + DAY,
		);
	}

	// A little history with people in it: a suspension, lifted again, and a change somebody was refused.
	later(20 * MINUTE);
	const judy = await run(cli, "people.get", { person: known(ids, "judy") });
	const suspended = await run(cli, "people.suspend", { person: judy.id, version: judy.version });
	later(30 * MINUTE);
	await run(cli, "people.unsuspend", { person: judy.id, version: suspended.version });
	audit(db, store.now(), known(ids, "bob"), "people.suspend", known(ids, "alice"), { person: known(ids, "alice"), address: "192.0.2.17", refused: true });

	// Sign-in through the invented GitHub: some accounts linked, one of somebody outside acme, one invitation open.
	time = Date.now();
	try {
		const app = github.createApp({ owner: { login: "acme", id: 9001, type: "Organization" }, public: true, members: true, callbacks: signIn.callbacks });
		github.install(app, "example-labs");
		github.install(app, "acme");
		await run(cli, "github.configure", { who: "both", organization: "acme", client_id: app.client_id, client_secret: app.client_secret, private_key: app.private_key });
		for (const name of LINKED) hub.change(now => signIn.attach(known(ids, name), github.user(name), true, now));
		const trent = await run(cli, "people.create", { id: crypto.randomUUID(), name: "trent" });
		const ends = dateOf(hub.meter.day() + 10);
		await run(cli, "invitations.create", { id: crypto.randomUUID(), login: "trent", person: trent.id, projects: [known(projectIds, "web-app")], ends });
		await run(cli, "invitations.create", { id: crypto.randomUUID(), login: "sam", projects: [known(projectIds, "mobile")] });
	} finally {
		github.stop();
		signIn.close();
	}
	store.close();
	writeFileSync(join(dir, DEMO_KEYS), JSON.stringify(demo), { mode: 0o600 });
}

if (import.meta.main) {
	const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { live: { type: "string" }, "github-port": { type: "string", default: GITHUB_PORT } } });
	if (positionals.length !== 1) {
		console.error("usage: bun packages/relay/src/seed-demo.ts <empty data directory> [--github-port 8766]\n       bun packages/relay/src/seed-demo.ts <seeded directory> --live ws://127.0.0.1:8765");
		process.exit(1);
	}
	const dir = resolve(positionals[0]);
	const fail = (error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	};
	if (values.live !== undefined) {
		try {
			live(dir, values.live);
		} catch (error) {
			fail(error);
		}
	} else {
		const port = Number(values["github-port"]);
		seed(dir, port).then(
			() =>
				console.log(
					`seeded ${join(dir, DB_FILE)}\nnow: bun packages/relay/src/main.ts serve --dir ${dir} --host 127.0.0.1 --port 8765 --github-url http://127.0.0.1:${port}\nand: bun packages/relay/src/main.ts console --dir ${dir}\nto see people connected: bun packages/relay/src/seed-demo.ts ${dir} --live ws://127.0.0.1:8765`,
				),
			fail,
		);
	}
}
