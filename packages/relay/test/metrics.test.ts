/** The numbers: counted once, on the right day, shown only to whom they may be, kept only as long as they may be. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApiError, createClient, type Input, type MetricsReport, type MetricsTable, type OperationId, type Output } from "@omp-mesh/api";
import { CLOSE, DAY, HOUR, MINUTE, newSecret, sha256, type UsageBatch } from "@omp-mesh/protocol";
import { restoreBackup } from "../src/store/backup";
import { Mesh, type Peer } from "./harness";

let mesh: Mesh;
afterEach(() => mesh.stop());

/** Any operation, as the relay's own command line runs it. */
async function api<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
	const reply = await mesh.admin({ cmd: "api", operation: id, input });
	return JSON.parse(reply.message ?? "null");
}

function read<T>(sql: string, ...params: (string | number)[]): T[] {
	const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
	try {
		return db.query<T, (string | number)[]>(sql).all(...params);
	} finally {
		db.close();
	}
}

const idOf = (name: string): string => read<{ id: string }>("SELECT id FROM members WHERE name = ?", name)[0].id;
const projectId = (name: string): string => read<{ id: string }>("SELECT id FROM projects WHERE name = ?", name)[0].id;
const personOf = (name: string, range: { from?: string; to?: string } = {}) => api("people.metrics", { person: idOf(name), ...range });
const relay = (range: { from?: string; to?: string } = {}) => api("metrics.relay", range);

async function open(member: string, options: Parameters<Mesh["open"]>[1] = {}, name = "laptop"): Promise<Peer> {
	return mesh.open(await mesh.device(member, name), options);
}

const batch = (peer: Peer, over: Partial<UsageBatch> = {}): UsageBatch => ({
	t: "usage",
	instance: peer.instance,
	seq: 1,
	age_s: 0,
	projects: ["web-app"],
	prompts: 0,
	runs: 0,
	run_s: 0,
	started: 0,
	joined: 0,
	secrets: 0,
	gated: 0,
	tools: [],
	agents: [],
	models: [],
	...over,
});

/** What `model_days` adds up to for each model, beside what `models` says of both its kinds of run. */
function sums(got: MetricsReport): { byDay: Record<string, number[]>; whole: Record<string, number[]> } {
	const byDay: Record<string, number[]> = {};
	const whole: Record<string, number[]> = {};
	const add = (into: Record<string, number[]>, name: string, values: number[]) => {
		into[name] = values.map((value, i) => value + (into[name]?.[i] ?? 0));
	};
	for (const day of got.model_days) add(byDay, day.model, [day.calls, day.tokens, day.cost_microusd]);
	for (const m of got.models) add(whole, m.model, [m.calls, m.input_tokens + m.output_tokens + m.cache_read_tokens + m.cache_write_tokens, m.cost_microusd]);
	return { byDay, whole };
}

const model = (over: Partial<UsageBatch["models"][number]> = {}) => ({
	model: "anthropic/claude-sonnet-4-5",
	caused: false,
	calls: 1,
	input: 100,
	output: 10,
	cache_read: 0,
	cache_write: 0,
	cost_microusd: 450,
	unpriced: 0,
	...over,
});

/** Sends a batch, lets the relay write it, and returns what it answered. */
async function report(peer: Peer, frame: UsageBatch): Promise<"ok" | string> {
	peer.write(frame);
	await peer.sync();
	mesh.advance(0);
	await peer.sync();
	const index = peer.frames.findIndex(f => (f.t === "usage_ok" && f.instance === frame.instance) || (f.t === "error" && f.id === frame.instance));
	const [answer] = peer.frames.splice(index, 1);
	if (index < 0 || !answer) throw new Error(`no answer to the batch; had ${JSON.stringify(peer.frames)}`);
	return answer.t === "usage_ok" && answer.seq === frame.seq ? "ok" : answer.t === "error" ? answer.code : JSON.stringify(answer);
}

async function status(peer: Peer, over: { state?: "idle" | "busy"; typed_ago_s?: number; private?: boolean; branch?: string; issue?: { repo: string; number: number } } = {}): Promise<void> {
	peer.write({ t: "status", state: "idle", ...over });
	await peer.next("pong");
}

/** A person's browser. */
function browser(name: string) {
	const token = newSecret();
	const db = new Database(join(mesh.dir, "relay.db"));
	db.query("INSERT INTO sessions(hash, member_id, created_at, seen_at) VALUES(?, ?, ?, ?)").run(sha256(token), idOf(name), mesh.time, mesh.time);
	db.close();
	const base = mesh.relay.url.replace(/^ws/, "http");
	const headers = { cookie: `mesh_session=${token}`, origin: base };
	return { call: createClient({ base, headers }), base, headers };
}

const refusal = (promise: Promise<unknown>) =>
	promise.then(
		() => "allowed",
		error => (error instanceof ApiError ? error.code : String(error)),
	);

/** Delivers a message to a conversation and has it enter there. */
async function deliver(from: Peer, to: Peer, draft: { to: string; project: string; reply_to?: string; body?: string }): Promise<string> {
	const sent = await from.say(draft);
	expect(sent.error).toBeUndefined();
	const grant = await to.accept(sent.id);
	await to.ack(sent.id, grant.attempt, "recorded");
	return sent.id;
}

describe("batches", () => {
	test("a lost confirmation, a repeat and a late one count once", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		expect(await report(alice, batch(alice, { seq: 1, prompts: 2 }))).toBe("ok");
		// The confirmation was lost: the same again, older now.
		expect(await report(alice, batch(alice, { seq: 1, prompts: 2, age_s: 90 }))).toBe("ok");
		expect((await personOf("alice")).totals.prompts).toBe(2);
		expect(await report(alice, batch(alice, { seq: 3, prompts: 5 }))).toBe("ok");
		// A lower number after a higher one was counted already, as far as the relay knows.
		expect(await report(alice, batch(alice, { seq: 2, prompts: 40 }))).toBe("ok");
		// Twice before anything was written.
		alice.write(batch(alice, { seq: 4, prompts: 1 }));
		expect(await report(alice, batch(alice, { seq: 4, prompts: 1 }))).toBe("ok");
		expect((await personOf("alice")).totals.prompts).toBe(8);
	});

	test("survive a relay that goes away, and a process that does", async () => {
		mesh = await Mesh.team();
		const device = await mesh.device("alice");
		const first = await mesh.open(device);
		const unsent = batch(first, { seq: 1, prompts: 3 });
		first.write(unsent);
		await first.sync();
		// The relay stops before the plugin heard anything, and comes back.
		await mesh.restart();
		const again = await mesh.open(device);
		expect(await report(again, unsent)).toBe("ok");
		// A later process of the same machine sends what the one that crashed had left.
		expect(await report(again, batch(again, { instance: first.instance, seq: 2, prompts: 4 }))).toBe("ok");
		// And one that never connected, such as a worker thread's.
		const worker = batch(again, { instance: crypto.randomUUID(), prompts: 1 });
		expect(await report(again, worker)).toBe("ok");
		expect(await report(again, worker)).toBe("ok");
		expect((await personOf("alice")).totals.prompts).toBe(8);
	});

	test("of another machine's process are refused, and from a machine not yet trusted", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		const bob = await open("bob");
		expect(await report(alice, batch(alice, { prompts: 1 }))).toBe("ok");
		expect(await report(bob, batch(bob, { instance: alice.instance, seq: 9, prompts: 100 }))).toBe("forbidden");
		// A process that has only connected is its machine's already.
		expect(await report(alice, batch(alice, { instance: bob.instance, prompts: 100 }))).toBe("forbidden");
		expect((await relay()).totals.prompts).toBe(1);

		const second = await mesh.device("alice", "desk", { vouched: false });
		const stranger = await mesh.open(second);
		expect(stranger.welcome.usage).toBeUndefined();
		expect(await report(stranger, batch(stranger, { prompts: 7 }))).toBe("unvouched");
		expect(alice.welcome.usage).toBe("people");
		expect((await personOf("alice")).totals.prompts).toBe(1);
	});

	test("too old to be placed are confirmed and left out", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		expect(await report(alice, batch(alice, { age_s: (31 * DAY) / 1000, prompts: 9 }))).toBe("ok");
		expect((await api("people.metrics", { person: idOf("alice"), days: 60 })).totals.prompts).toBe(0);
	});

	test("of two omps in one conversation both count, the conversation once", async () => {
		mesh = await Mesh.team();
		const first = await open("alice");
		await status(first, { state: "busy" });
		const second = await mesh.open(first.device, { agentKey: first.agentKey });
		expect(await first.closed).toBe(CLOSE.replaced);
		await status(second, { state: "busy" });
		expect(await report(second, batch(second, { prompts: 2 }))).toBe("ok");
		expect(await report(second, batch(second, { instance: first.instance, prompts: 3 }))).toBe("ok");
		const totals = (await personOf("alice")).totals;
		expect([totals.prompts, totals.conversations]).toEqual([5, 1]);
	});

	test("add up tools, agents, models and machines", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		const frame = batch(alice, {
			omp: "19.8.11",
			plugin: "0.2.0",
			system: "linux",
			runs: 2,
			run_s: 60,
			started: 1,
			joined: 1,
			secrets: 1,
			gated: 2,
			tools: [{ kind: "read", n: 3 }, { kind: "mcp", n: 1 }],
			agents: [{ kind: "scout", n: 2 }],
			models: [model({ calls: 2 }), model({ caused: true, unpriced: 1, cost_microusd: 0 }), model({ model: "other" })],
		});
		expect(await report(alice, frame)).toBe("ok");
		const got = await personOf("alice");
		expect(got.totals).toMatchObject({ runs: 2, run_s: 60, started_by_message: 1, joined_by_message: 1, secrets: 1, gated: 2, tool_calls: 4, subagents: 2, calls: 4, input_tokens: 300, cost_microusd: 900, unpriced_calls: 1 });
		expect(got.tools).toEqual([
			{ kind: "read", n: 3 },
			{ kind: "mcp", n: 1 },
		]);
		expect(got.agents).toEqual([{ kind: "scout", n: 2 }]);
		expect(got.models.map(m => [m.model, m.caused, m.calls])).toEqual([
			["anthropic/claude-sonnet-4-5", false, 2],
			["other", false, 1],
			["anthropic/claude-sonnet-4-5", true, 1],
		]);
		expect(got.machines).toEqual([{ id: alice.device.id, name: "laptop", omp: "19.8.11", plugin: "0.2.0", system: "linux", last_day: "2027-01-15" }]);
	});
});

describe("days", () => {
	test("are the relay's zone's, across the start of summer time", async () => {
		mesh = await Mesh.team();
		const { version } = await api("settings.get", {});
		await api("settings.update", { time_zone: "Europe/Berlin", version });
		// 23:50 in Berlin on the night summer time begins.
		mesh.time = Date.parse("2027-03-27T22:50:00Z");
		const alice = await open("alice");
		await status(alice, { typed_ago_s: 0 });
		mesh.advance(20 * MINUTE);
		await status(alice, { typed_ago_s: 0 });
		expect(await report(alice, batch(alice, { seq: 1, prompts: 1, age_s: 30 * 60 }))).toBe("ok");
		expect(await report(alice, batch(alice, { seq: 2, prompts: 10 }))).toBe("ok");
		// 22:30 UTC is half past midnight once the clocks have gone forward.
		mesh.time = Date.parse("2027-03-28T22:30:00Z");
		await status(alice, { typed_ago_s: 10 });

		const got = await personOf("alice", { from: "2027-03-27", to: "2027-03-29" });
		expect(got.time_zone).toBe("Europe/Berlin");
		expect(got.days.map(d => [d.date, d.prompts])).toEqual([
			["2027-03-27", 1],
			["2027-03-28", 10],
			["2027-03-29", 0],
		]);
		expect(got.days.map(d => [d.first_at, d.last_at])).toEqual([
			[Date.parse("2027-03-27T22:50:00Z"), Date.parse("2027-03-27T22:50:00Z")],
			[Date.parse("2027-03-27T23:10:00Z"), Date.parse("2027-03-27T23:10:00Z")],
			[Date.parse("2027-03-28T22:29:50Z"), Date.parse("2027-03-28T22:29:50Z")],
		]);
		expect(got.active_days).toBe(3);
		expect(got.previous).toEqual({ from: "2027-03-24", to: "2027-03-26" });
	});

	test("open time counts each second once, an idle laptop is not at work, and a held conversation is nobody's", async () => {
		mesh = await Mesh.team();
		const one = await open("bob", { projects: ["web-app", "api"] });
		const two = await mesh.open(one.device, { projects: ["api"] });
		for (let beat = 0; beat < 5; beat++) {
			await status(one, { typed_ago_s: 3600 });
			await status(two);
			mesh.advance(15_000);
		}
		let got = await personOf("bob");
		expect(got.totals).toMatchObject({ open_s: 60, conversations: 0 });
		expect([got.active_days, got.days.at(-1)?.first_at]).toEqual([0, undefined]);
		expect(got.projects.map(p => [p.name, p.open_s])).toEqual([
			["api", 60],
			["web-app", 60],
		]);

		await status(one, { private: true, state: "busy", typed_ago_s: 0 });
		const sent = await one.say({ to: "alice@web-app", project: "web-app" });
		expect(sent.error).toBeUndefined();
		await status(one, { private: true, state: "busy", typed_ago_s: 0 });
		got = await personOf("bob");
		expect(got.totals).toMatchObject({ conversations: 0, sent: 0 });
		expect(got.active_days).toBe(0);
	});
});

describe("a conversation on several projects", () => {
	test("counts once in every sum, and in each project's own", async () => {
		mesh = await Mesh.team();
		const bob = await open("bob", { projects: ["web-app", "api", "secret"] });
		await status(bob, { state: "busy" });
		// Nobody's numbers go to a project they are not on.
		expect(await report(bob, batch(bob, { projects: ["secret", "web-app", "api"], prompts: 5, models: [model()] }))).toBe("ok");
		const own = await personOf("bob");
		expect(own.totals).toMatchObject({ prompts: 5, conversations: 1, calls: 1 });
		expect((await relay()).totals).toMatchObject({ prompts: 5, conversations: 1, calls: 1 });
		expect(own.projects.map(p => [p.name, p.prompts, p.calls]).sort()).toEqual([
			["api", 5, 1],
			["web-app", 5, 1],
		]);
		for (const name of ["web-app", "api"]) expect((await api("projects.metrics", { project: projectId(name) })).totals).toMatchObject({ prompts: 5, calls: 1, conversations: 1 });
		expect((await api("projects.metrics", { project: projectId("secret") })).totals.prompts).toBe(0);
		const table: MetricsTable = await api("metrics.projects", {});
		expect(table.rows.map(row => [row.name, row.totals.prompts])).toEqual([
			["api", 5],
			["secret", 0],
			["web-app", 5],
		]);
	});
});

describe("between people", () => {
	test("messages are counted as they happen, held as one number, replies in steps", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice", { projects: ["web-app"] });
		const bob = await open("bob");
		const question = await deliver(alice, bob, { to: "bob@web-app", project: "web-app" });
		mesh.advance(45_000);
		await deliver(bob, alice, { to: alice.address, project: "web-app", reply_to: question });

		// Held, taken by a prompt, given back, held again: one.
		const second = await alice.say({ to: "bob@web-app", project: "web-app" });
		const offer = await bob.next("offer", f => f.delivery === second.id);
		await bob.ack(second.id, offer.attempt, "held", "held_conversation");
		bob.write({ t: "take_held", max_bytes: 1024 });
		const held = await bob.next("grant", f => f.delivery === second.id);
		await bob.ack(second.id, held.attempt, "released");

		const third = await alice.say({ to: "bob@web-app", project: "web-app" });
		const refused = await bob.next("offer", f => f.delivery === third.id);
		await bob.ack(third.id, refused.attempt, "refused", "untrusted");
		expect((await alice.say({ to: "nobody@web-app", project: "web-app" })).error).toBe("not_found");
		// To herself: nothing between people.
		await alice.say({ to: "alice@web-app", project: "web-app" });
		mesh.advance(25 * HOUR);

		const range = { from: "2027-01-15", to: "2027-01-16" };
		const a = await personOf("alice", range);
		const b = await personOf("bob", range);
		expect(a.totals).toMatchObject({ sent: 3, received: 1, got_reply: 1, refused: 2, expired: 1, held: 0 });
		expect(b.totals).toMatchObject({ sent: 1, received: 1, held: 1, got_reply: 0 });
		expect(a.exchanged.map(e => [e.name, e.to_them, e.from_them])).toEqual([["bob", 1, 1]]);
		// The reply took Bob under a minute, and he typed nothing: that is the plugin's to say.
		expect(b.replies.find(step => step.upto_s === 60)).toEqual({ upto_s: 60, auto: 0, other: 1 });
		expect([b.reply_median_s, b.auto_reply_median_s]).toEqual([60, undefined]);
	});

	test("a reply the plugin calls automatic is kept apart, and a send over a limit is one reached", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice", { projects: ["web-app"] });
		const bob = await open("bob");
		const question = await deliver(alice, bob, { to: "bob@web-app", project: "web-app" });
		mesh.advance(5000);
		bob.write({ t: "send", envelope: bob.envelope({ to: alice.address, project: "web-app", reply_to: question }), auto: true });
		await bob.sync();
		const got = await personOf("bob");
		expect([got.auto_reply_median_s, got.reply_median_s]).toEqual([10, undefined]);

		// One question to anyone may be open at a time.
		expect((await alice.say({ to: "anyone@web-app", project: "web-app" })).error).toBeUndefined();
		expect((await alice.say({ to: "anyone@web-app", project: "web-app" })).error).toBe("question_open");
		expect((await personOf("alice")).totals.limits).toBe(1);
	});

	test("the same issue is detected once a day for both", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice", { projects: ["web-app"] });
		const bob = await open("bob", { projects: ["web-app"] });
		const issue = { repo: "github.com/acme/web-app", number: 3 };
		await status(alice, { issue });
		await status(bob, { issue });
		await status(bob);
		await status(bob, { issue });
		expect((await personOf("alice")).totals.same_issue).toBe(1);
		expect((await personOf("bob")).totals.same_issue).toBe(1);
	});
});

/** web-app gets dave, erin and frank beside alice and bob; each sends one batch today. */
async function fivePeople(): Promise<Record<string, Peer>> {
	for (const name of ["dave", "erin", "frank"]) await mesh.admin({ cmd: "member-add", name, projects: ["web-app"] });
	const peers: Record<string, Peer> = {};
	for (const name of ["alice", "bob", "dave", "erin", "frank"]) peers[name] = await open(name, { projects: ["web-app"] });
	return peers;
}

describe("who sees what", () => {
	test("a person sees of themselves what an admin sees, and as JSON or CSV", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		await status(alice, { state: "busy" });
		await report(alice, batch(alice, { prompts: 2, models: [model()] }));
		const me = browser("alice");
		const mine: MetricsReport = await me.call("me.metrics", { days: 30 });
		expect(mine).toEqual(await api("people.metrics", { person: idOf("alice"), days: 30 }));
		expect(mine.days.length).toBe(30);

		const csv = await (await fetch(`${me.base}/api/v1/me/metrics?format=csv&days=2`, { headers: me.headers })).text();
		const [header, , today] = csv.trim().split("\r\n");
		expect(header.split(",").slice(0, 4)).toEqual(["date", "first_at", "last_at", "open_s"]);
		expect(today.split(",")[header.split(",").indexOf("prompts")]).toBe("2");
		const models = await (await fetch(`${me.base}/api/v1/me/metrics?format=csv&group_by=model`, { headers: me.headers })).text();
		expect(models).toContain("anthropic/claude-sonnet-4-5,false,1,100,10");
		expect(await refusal(me.call("people.metrics", { person: idOf("bob") }))).toBe("forbidden");
	});

	test("sums of fewer than five people are not told to whoever is no admin", async () => {
		mesh = await Mesh.team();
		const peers = await fivePeople();
		const me = browser("alice");
		const webApp = projectId("web-app");
		// Four at work yesterday, five today.
		for (const name of ["alice", "bob", "dave", "erin"]) await report(peers[name], batch(peers[name], { prompts: 1 }));
		expect(await refusal(me.call("metrics.relay", {}))).toBe("too_few_people");
		mesh.advance(DAY);
		// A day later the browser has to sign in again.
		const later = browser("alice");
		for (const name of Object.keys(peers)) await report(peers[name], batch(peers[name], { seq: 2, prompts: 10, models: [model({ model: name === "alice" ? "other" : "openai/gpt-5" })] }));

		const seen: MetricsReport = await later.call("metrics.relay", {});
		// The day with four is left out of everything, so no difference of two ranges gives it away.
		expect(seen.days.map(d => [d.date, d.prompts])).toEqual([["2027-01-16", 50]]);
		expect(seen.totals.prompts).toBe(50);
		expect(seen.days[0].first_at).toBeUndefined();
		// Only one of them used the other model.
		expect(seen.models.map(m => m.model)).toEqual([]);
		expect(seen.model_days).toEqual([]);
		expect((await later.call("projects.metrics", { project: webApp })).totals.prompts).toBe(50);
		expect((await relay()).totals.prompts).toBe(54);
		expect((await later.call("metrics.projects", {})).rows.map(row => [row.name, row.totals.prompts])).toEqual([["web-app", 50]]);

		// Not one they are not on, which is not there to them; and api has two people.
		expect(await refusal(later.call("projects.metrics", { project: projectId("api") }))).toBe("not_found");
		expect(await refusal(browser("bob").call("projects.metrics", { project: projectId("api") }))).toBe("too_few_people");

		const small = await api("teams.create", { id: crypto.randomUUID(), name: "pair" });
		for (const name of ["alice", "bob"]) await api("teams.addMember", { team: small.id, person: idOf(name) });
		expect(await refusal(later.call("teams.metrics", { team: small.id }))).toBe("too_few_people");
		expect((await later.call("metrics.teams", {})).rows).toEqual([]);
		// An admin sees it, as they see each of them.
		expect((await api("teams.metrics", { team: small.id, days: 2 })).totals.prompts).toBe(22);
	});
});

describe("models by day", () => {
	test("add up to the models of the same report, and tell a member nothing of fewer than five", async () => {
		mesh = await Mesh.team();
		const peers = await fivePeople();
		const send = async (names: string[], seq: number, used: ReturnType<typeof model>[]) => {
			for (const name of names) await report(peers[name], batch(peers[name], { seq, models: used }));
		};
		const everyone = Object.keys(peers);
		const shared = model({ model: "openai/gpt-5", cache_read: 7, cache_write: 3 });
		const rare = model({ model: "google/gemini-2.5-pro" });
		// Four at work: the day is nobody's to see but an admin's.
		await send(everyone.slice(0, 4), 1, [shared]);
		mesh.advance(DAY);
		// Five used the shared model, one of them for a message too, and one of them the rare one.
		await send(everyone, 2, [shared, rare].slice(0, 1));
		await report(peers.alice, batch(peers.alice, { seq: 3, models: [rare, { ...shared, caused: true }] }));
		mesh.advance(DAY);
		// At work all five, but the rare model is now used by all of them and the shared one by one.
		await send(everyone, 4, [rare]);
		await report(peers.bob, batch(peers.bob, { seq: 5, models: [shared] }));

		const range = { from: "2027-01-15", to: "2027-01-17" };
		const admin = await relay(range);
		expect(admin.model_days.map(d => [d.date, d.model, d.calls, d.tokens])).toEqual([
			["2027-01-15", "openai/gpt-5", 4, 480],
			["2027-01-16", "google/gemini-2.5-pro", 1, 110],
			["2027-01-16", "openai/gpt-5", 6, 720],
			["2027-01-17", "google/gemini-2.5-pro", 5, 550],
			["2027-01-17", "openai/gpt-5", 1, 120],
		]);
		expect(sums(admin).byDay).toEqual(sums(admin).whole);

		const seen: MetricsReport = await browser("alice").call("metrics.relay", range);
		expect(seen.days.map(d => d.date)).toEqual(["2027-01-16", "2027-01-17"]);
		expect(seen.model_days).toEqual([
			{ date: "2027-01-16", model: "openai/gpt-5", calls: 5, tokens: 600, cost_microusd: 2250 },
			{ date: "2027-01-17", model: "google/gemini-2.5-pro", calls: 5, tokens: 550, cost_microusd: 2250 },
		]);
		// Nor does the range hold them: one caused run, and one person on a model on a day, are in neither.
		expect(seen.models.map(m => [m.model, m.caused, m.calls])).toEqual([
			["google/gemini-2.5-pro", false, 5],
			["openai/gpt-5", false, 5],
		]);
		expect(sums(seen).byDay).toEqual(sums(seen).whole);
	});
});

/** Every number of a report that can be added up over days, under the part it is of. */
function parts(got: MetricsReport): Record<string, number> {
	const out: Record<string, number> = {};
	const add = (key: string, value: unknown) => {
		if (typeof value === "number" && value !== 0) out[key] = (out[key] ?? 0) + value;
	};
	const each = (key: string, numbers: object) => {
		for (const [field, value] of Object.entries(numbers)) add(`${key} ${field}`, value);
	};
	each("total", got.totals);
	add("active_days", got.active_days);
	for (const tool of got.tools) add(`tool ${tool.kind}`, tool.n);
	for (const agent of got.agents) add(`agent ${agent.kind}`, agent.n);
	for (const step of got.replies) {
		add(`reply ${step.upto_s} auto`, step.auto);
		add(`reply ${step.upto_s} other`, step.other);
	}
	for (const { model, caused, ...numbers } of got.models) each(`model ${model} ${caused}`, numbers);
	for (const { date, model, ...numbers } of got.model_days) each(`model_day ${date} ${model}`, numbers);
	for (const { id: _, name, ...numbers } of got.projects) each(`project ${name}`, numbers);
	return out;
}

function tableParts(got: MetricsTable): Record<string, number> {
	const out: Record<string, number> = {};
	for (const row of got.rows) {
		for (const [field, value] of [...Object.entries(row.totals), ["active_days", row.active_days] as const]) if (value !== 0) out[`${row.name} ${field}`] = value;
	}
	return out;
}

function added(all: Record<string, number>[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const one of all) for (const [key, value] of Object.entries(one)) out[key] = (out[key] ?? 0) + value;
	return out;
}

describe("a member's range", () => {
	test("is its single days added up, in every part", async () => {
		mesh = await Mesh.team();
		const peers = await fivePeople();
		const everyone = Object.keys(peers);
		// api is a second project of all five.
		for (const name of ["alice", "dave", "erin", "frank"]) await mesh.admin({ cmd: "member-add", name, projects: ["api"] });
		for (const name of everyone) peers[name] = await mesh.open(peers[name].device, { agentKey: peers[name].agentKey, instance: peers[name].instance, projects: ["web-app", "api"] });
		const team = await api("teams.create", { id: crypto.randomUUID(), name: "web" });
		for (const name of everyone) await api("teams.addMember", { team: team.id, person: idOf(name) });
		const seq: Record<string, number> = {};
		const send = async (name: string, project: string, over: Partial<UsageBatch>) => {
			seq[name] = (seq[name] ?? 0) + 1;
			expect(await report(peers[name], batch(peers[name], { seq: seq[name], projects: [project], prompts: 1, models: [model()], ...over }))).toBe("ok");
		};

		// All five on api, one of them with a tool and an agent nobody else has, and a reply.
		for (const name of everyone) await send(name, "api", { tools: [{ kind: "read", n: 1 }] });
		await send("dave", "api", { tools: [{ kind: "web", n: 2 }], agents: [{ kind: "scout", n: 1 }] });
		const question = await deliver(peers.alice, peers.bob, { to: "bob@web-app", project: "web-app" });
		await deliver(peers.bob, peers.alice, { to: peers.alice.address, project: "web-app", reply_to: question });
		mesh.advance(DAY);
		// All five at work, one of them alone on api.
		for (const name of everyone) await send(name, name === "bob" ? "api" : "web-app", {});
		mesh.advance(DAY);
		// Four at work: a day nobody but an admin sees.
		for (const name of everyone.slice(0, 4)) await send(name, "api", {});

		const me = browser("bob");
		const days = ["2027-01-15", "2027-01-16", "2027-01-17"];
		const range = { from: days[0], to: days[2] };
		const orNothing = async <T>(promise: Promise<T>, of: (got: T) => Record<string, number>) => {
			try {
				return of(await promise);
			} catch (error) {
				if (error instanceof ApiError && error.code === "too_few_people") return {};
				throw error;
			}
		};
		const views: ((day: { from: string; to: string }) => Promise<Record<string, number>>)[] = [
			day => orNothing(me.call("metrics.relay", day), parts),
			day => orNothing(me.call("teams.metrics", { team: team.id, ...day }), parts),
			day => orNothing(me.call("projects.metrics", { project: projectId("api"), ...day }), parts),
			day => orNothing(me.call("metrics.teams", day), tableParts),
			day => orNothing(me.call("metrics.projects", day), tableParts),
		];
		for (const view of views) {
			const singles = [];
			for (const day of days) singles.push(await view({ from: day, to: day }));
			const whole = await view(range);
			expect(Object.keys(whole).length).toBeGreaterThan(0);
			expect(whole).toEqual(added(singles));
		}

		const seen = await me.call("metrics.relay", range);
		// The second day is told, but neither Bob alone on api nor the four on web-app are a project's sum of five.
		expect(seen.totals.prompts).toBe(11);
		expect(seen.projects.map(p => [p.name, p.prompts])).toEqual([["api", 6]]);
		expect((await relay(range)).projects.map(p => [p.name, p.prompts]).sort()).toEqual([
			["api", 11],
			["web-app", 4],
		]);
	});
});

describe("only groups", () => {
	test("stops the collection per person, and nothing under a name remains", async () => {
		mesh = await Mesh.team();
		const peers = await fivePeople();
		const team = await api("teams.create", { id: crypto.randomUUID(), name: "web" });
		for (const name of Object.keys(peers)) await api("teams.addMember", { team: team.id, person: idOf(name) });
		await status(peers.alice, { state: "busy" });
		await report(peers.alice, batch(peers.alice, { prompts: 3, omp: "19.8.11", models: [model()] }));
		await deliver(peers.alice, peers.bob, { to: "bob@web-app", project: "web-app" });
		// Of an earlier day, which goes into the sums on a later tick.
		await report(peers.erin, batch(peers.erin, { prompts: 2, age_s: (3 * DAY) / 1000 }));

		const { version } = await api("settings.get", {});
		await api("settings.update", { metrics: "groups", version });
		expect((await peers.alice.next("welcome", f => f.usage === "groups")).usage).toBe("groups");
		// Nothing under a name is told from the moment of the switch.
		expect((await personOf("erin")).totals.prompts).toBe(0);
		await status(peers.alice, { state: "busy", typed_ago_s: 0 });
		await report(peers.bob, batch(peers.bob, { prompts: 4, omp: "19.8.11" }));
		for (let tick = 0; tick < 3; tick++) mesh.advance(0);
		expect(read("SELECT 1 FROM metric_ids WHERE kind = 'person'")).toEqual([]);

		for (const table of ["activity_days", "usage_days", "reply_days", "machine_days"]) expect(read(`SELECT 1 FROM ${table} WHERE who > 0 OR (who <> 0 AND who IS NULL)`)).toEqual([]);
		expect(read("SELECT 1 FROM exchange_days")).toEqual([]);
		expect(read("SELECT 1 FROM activity_days WHERE first_at IS NOT NULL")).toEqual([]);
		const own = await browser("alice").call("me.metrics", {});
		expect([own.collecting, own.totals.prompts, own.machines, own.exchanged]).toEqual(["groups", 0, [], []]);
		expect((await api("metrics.people", {})).rows).toEqual([]);
		// What was recorded before stays in the sums, and the team's.
		expect((await relay()).totals).toMatchObject({ prompts: 9, calls: 1, sent: 1, received: 1 });
		expect((await api("teams.metrics", { team: team.id })).totals).toMatchObject({ prompts: 9, calls: 1 });
		expect((await api("projects.metrics", { project: projectId("web-app") })).totals.prompts).toBe(9);
		expect((await browser("bob").call("teams.metrics", { team: team.id })).totals.prompts).toBe(9);
		// A sum over two people would be theirs, to an admin too.
		expect(await refusal(api("projects.metrics", { project: projectId("api") }))).toContain("fewer than 5 people");
		expect((await api("metrics.projects", {})).rows.map(row => row.name)).toEqual(["web-app"]);
	});
});

describe("keeping and deleting", () => {
	test("days become months after 13 months and are gone after four years", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		await status(alice, { typed_ago_s: 0 });
		await report(alice, batch(alice, { seq: 1, prompts: 1, omp: "19.8.9", models: [model()] }));
		mesh.advance(DAY);
		await report(alice, batch(alice, { seq: 2, prompts: 2, omp: "19.8.11", models: [model()] }));
		const january = { from: "2027-01-10", to: "2027-01-31" };
		expect((await personOf("alice", january)).days.filter(d => d.prompts > 0).map(d => d.date)).toEqual(["2027-01-15", "2027-01-16"]);

		mesh.time = Date.parse("2028-03-05T12:00:00Z");
		for (let tick = 0; tick < 4; tick++) mesh.advance(0);
		const rolled = await personOf("alice", january);
		// A month cannot be split, so the range starts with the month.
		expect([rolled.from, rolled.days.length]).toEqual(["2027-01-01", 1]);
		expect(rolled.model_days).toEqual([{ date: "2027-01-01", model: "anthropic/claude-sonnet-4-5", calls: 2, tokens: 220, cost_microusd: 900 }]);
		expect(rolled.days[0]).toMatchObject({ date: "2027-01-01", prompts: 3, calls: 2 });
		expect(rolled.days[0].first_at).toBeUndefined();
		expect(rolled.totals.prompts).toBe(3);
		expect(rolled.machines.map(m => m.omp)).toEqual(["19.8.11"]);

		mesh.time = Date.parse("2031-03-05T12:00:00Z");
		mesh.advance(0);
		for (const table of ["activity_days", "usage_days", "machine_days"]) expect(read(`SELECT 1 FROM ${table} WHERE day < ?`, Date.parse("2027-02-01") / DAY)).toEqual([]);
	});

	test("a person who left is folded into the sums after 90 days", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice");
		await report(alice, batch(alice, { prompts: 6 }));
		const id = idOf("alice");
		await mesh.admin({ cmd: "member-remove", name: "alice", projects: [] });
		mesh.advance(89 * DAY);
		const range = { from: "2027-01-15", to: "2027-01-15" };
		expect((await api("people.metrics", { person: id, ...range })).totals.prompts).toBe(6);
		mesh.advance(2 * DAY);
		expect((await api("people.metrics", { person: id, ...range })).totals.prompts).toBe(0);
		expect((await relay(range)).totals.prompts).toBe(6);
		expect((await api("projects.metrics", { project: projectId("web-app"), ...range })).totals.prompts).toBe(6);
		expect(read("SELECT 1 FROM metric_ids WHERE kind = 'person' AND ref = ?", id)).toEqual([]);
	});

	test("an owner's deletion takes the name at once, and a restored backup does not bring it back", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice", { projects: ["web-app"] });
		const bob = await open("bob");
		await report(alice, batch(alice, { prompts: 6, omp: "19.8.11" }));
		await deliver(alice, bob, { to: "bob@web-app", project: "web-app" });
		mesh.advance(0);
		const backup = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file: backup });

		await api("people.deleteMetrics", { person: idOf("alice") });
		const gone = await personOf("alice");
		expect([gone.totals.prompts, gone.totals.sent, gone.machines]).toEqual([0, 0, []]);
		expect((await relay()).totals).toMatchObject({ prompts: 6, sent: 1, received: 1 });
		expect((await personOf("bob")).exchanged).toEqual([{ name: "someone whose numbers were deleted", to_them: 0, from_them: 1 }]);

		await mesh.relay.stop();
		for (const file of ["relay.db", "relay.db-wal", "relay.db-shm"]) rmSync(join(mesh.dir, file), { force: true });
		restoreBackup(mesh.dir, backup);
		await mesh.boot();
		expect((await personOf("alice")).totals.prompts).toBe(0);
		expect((await relay()).totals.prompts).toBe(6);
	});
});

describe("never text", () => {
	test("nothing a person or a repository could name reaches the numbers", async () => {
		mesh = await Mesh.team();
		const alice = await open("alice", { projects: ["web-app", "zz-marked-project"] });
		const bob = await open("bob");
		await status(alice, { state: "busy", branch: "zz-marked-branch" });
		await deliver(alice, bob, { to: "bob@web-app", project: "web-app", body: "zz-marked-body" });
		await report(alice, batch(alice, { projects: ["zz-marked-project", "web-app"], prompts: 1 }));
		for (const marked of [
			{ omp: "zz-marked-version" },
			{ plugin: "1.0.0-zz-marked" },
			{ system: "zz-marked" },
			{ tools: [{ kind: "zz-marked-tool", n: 1 }] },
			{ agents: [{ kind: "zz-marked-agent", n: 1 }] },
			{ models: [model({ model: "zz marked model" })] },
		]) {
			alice.raw(JSON.stringify({ ...batch(alice, { seq: 2 }), ...marked }));
			expect((await alice.next("error")).code).toBe("bad_frame");
		}
		mesh.advance(0);
		const stored = ["metric_ids", "activity_days", "usage_days", "reply_days", "exchange_days", "machine_days", "usage_batches"].flatMap(table => read(`SELECT * FROM ${table}`));
		expect(stored.length).toBeGreaterThan(3);
		const told = [await personOf("alice"), await relay(), await api("metrics.people", {}), await api("metrics.projects", {})];
		expect(JSON.stringify([stored, told])).not.toContain("marked");
	});
});
