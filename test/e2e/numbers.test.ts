/**
 * The numbers from real omps to a real relay (docs/console.md, Metrics): what the fake model served is what the relay
 * holds, each call once, and nothing but numbers.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Captured, textOf } from "../harness/fake-provider";
import { type Omp, until } from "../harness/omp";
import { command, connected, pair, type RelayHost, World } from "./world";

let world: World;
beforeAll(async () => {
	world = await World.create({ here: true });
});
afterEach(() => world.tell());
afterAll(() => world?.close());

/** What omp does not report: it tries a model's thinking levels out when the model is first chosen. */
const reported = (request: Captured) => request.served !== undefined && !textOf(request.messages[0]?.content).startsWith("What is 17 times 23?");

/** Real processes on a real clock: that something did not happen shows only by letting it have the time to. */
const SETTLE_MS = 1500;

interface Sums {
	calls: number;
	input: number;
	output: number;
	cache_read: number;
}

/** Calls and tokens the fake models of these omps served. */
function served(...omps: Omp[]): Sums {
	const sum = { calls: 0, input: 0, output: 0, cache_read: 0 };
	for (const { served: usage } of omps.flatMap(omp => omp.requests.filter(reported))) {
		sum.calls++;
		sum.input += usage!.input;
		sum.output += usage!.output;
		sum.cache_read += usage!.cacheRead;
	}
	return sum;
}

function query<T>(relay: RelayHost, sql: string): T {
	relay.tick();
	const db = new Database(join(relay.dir, "relay.db"), { readonly: true });
	try {
		return db.query(sql).get() as T;
	} finally {
		db.close();
	}
}

const usage = (relay: RelayHost) =>
	query<Sums>(
		relay,
		"SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output, coalesce(sum(cache_read), 0) AS cache_read FROM usage_days WHERE prim = 1",
	);

const ACTIVITY = ["prompts", "runs", "started_by_message", "joined_by_message", "secrets", "gated", "tool_shell", "tool_read", "tool_task", "tool_edit", "agent_task"] as const;

const activity = (relay: RelayHost) =>
	query<Record<(typeof ACTIVITY)[number], number>>(relay, `SELECT ${ACTIVITY.map(name => `coalesce(sum(${name}), 0) AS ${name}`).join(", ")} FROM activity_days WHERE prim = 1`);

const folders = async (machine: string) => {
	const relays = join(world.root, machine, "agent/omp-mesh/relays");
	return (await readdir(relays)).map(key => join(relays, key));
};

/** Names of the batches not yet confirmed, and of those still being added up. */
async function waiting(machine: string): Promise<string[]> {
	const names = await Promise.all((await folders(machine)).map(dir => readdir(join(dir, "numbers")).catch(() => [])));
	return names.flat().filter(name => name.endsWith(".json") || name.endsWith(".open"));
}

/** Waits until the relay has as many calls as the models served, and then that it stays so. */
async function arrived(relay: RelayHost, expected: () => Sums, ms = 40_000): Promise<void> {
	await until("every call at the relay", () => (usage(relay).calls >= expected().calls ? true : undefined), ms);
	await Bun.sleep(SETTLE_MS);
	expect(usage(relay)).toEqual(expected());
}

const notices = (omp: Omp) => omp.frames.filter(frame => frame.type === "extension_ui_request" && frame.method === "notify" && String(frame.message).includes("records numbers"));

const subagents = (count: number, seconds = 3): [string, object] => [
	"task",
	{ context: "probe", i: "x", tasks: Array.from({ length: count }, (_, n) => ({ name: `Probe${n}`, solutionSpace: "one", task: `do it\nSCRIPT:${JSON.stringify([["bash", { command: `sleep ${seconds}` }]])}` })) },
];

/** Waits for the end of a run nobody typed for: `turn` waits only for its own. */
const idle = (omp: Omp) => until("the run to end", () => (omp.frames.findLast(frame => frame.type === "agent_start" || frame.type === "agent_end")?.type === "agent_end" ? true : undefined));

/** The subagents whose results are before the model. */
const finished = (omp: Omp) => new Set(omp.requests.flatMap(request => request.messages.flatMap(message => [...textOf(message.content).matchAll(/<task-result id="(\w+)"/g)].map(([, id]) => id))));

describe("numbers", () => {
	test("a session with twelve subagents, a question from a teammate, a compaction, a fork and a resume counts each call once", async () => {
		const config = "compaction:\n  keepRecentTokens: 1\n";
		const { relay, desktop, laptop, lap } = await pair(world, "counted", { config });
		expect(notices(desktop)).toHaveLength(1);
		expect(notices(laptop)).toHaveLength(1);

		await laptop.turn([["bash", { command: "true" }], ["read", { path: "agent://peers" }]]).done();
		await laptop.turn([subagents(12)]).done(90_000);
		// They come in several messages. Until the last one is read, what follows would join that run instead of starting one.
		await until("the subagents' results", () => (finished(laptop).size === 12 ? true : undefined), 90_000);
		await idle(laptop);
		await desktop.turn([["write", { path: `agent://${lap}`, content: "SIDEQ how far are you?" }]]).done();
		await until("the answer at the desktop", () => (desktop.requests.some(request => request.messages.some(message => textOf(message.content).includes("SIDE-ANSWER"))) ? true : undefined));
		await idle(desktop);
		// What the plugin itself stopped: a secret in a message.
		const secret = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
		await desktop.turn([["write", { path: `agent://${lap}`, content: `use ${secret}` }]]).done();
		// A reply omp removes and asks for again, one that fails after the provider billed it, and one turned away unread.
		await laptop.turn([], "FAULT:empty:a\n").done(60_000);
		await laptop.turn([], "FAULT:cut:b\n").done(60_000);
		await laptop.turn([], "FAULT:http:c\n").done(60_000);
		await laptop.rpc("compact");
		await laptop.rpc("fork");
		await laptop.turn([]).done();
		expect(await command(laptop, "/mesh")).toContain("Numbers are recorded here (kept per person, never text). Today from this machine: ");
		await laptop.close();

		const resumed = await world.omp("laptop", join(world.root, "laptop/code/counted"), { config, args: ["--continue"] });
		await connected(resumed);
		await resumed.turn([]).done();
		expect(notices(resumed)).toHaveLength(0);

		await arrived(relay, () => served(desktop, laptop, resumed));
		const counted = activity(relay);
		expect(counted).toMatchObject({ prompts: 9, secrets: 1, gated: 0, tool_shell: 13, tool_read: 1, tool_task: 1, tool_edit: 3, agent_task: 12 });
		// The question woke the laptop's agent. The answer woke the desktop's or joined the run that was still going.
		expect(counted.started_by_message + counted.joined_by_message).toBe(2);
		expect(counted.runs).toBe(9 + counted.started_by_message);
		// The laptop's agent wrote the answer and ended its run; on the desktop, what the answer started.
		expect(query<{ calls: number }>(relay, "SELECT coalesce(sum(calls), 0) AS calls FROM usage_days WHERE prim = 1 AND caused = 1").calls).toBe(1 + counted.started_by_message);
		expect(query<{ names: string }>(relay, "SELECT group_concat(DISTINCT m.name) AS names FROM usage_days u JOIN metric_ids m ON m.id = u.model").names).toBe("other");
		expect(query<{ unpriced: number }>(relay, "SELECT sum(unpriced) AS unpriced FROM usage_days WHERE prim = 1").unpriced).toBe(usage(relay).calls);
		expect(await waiting("laptop")).toEqual([]);
	}, 240_000);

	test("a killed omp loses nothing it counted, and a relay that was away gets it all", async () => {
		const { relay, desktop, laptop } = await pair(world, "killed");
		const turn = laptop.turn([["bash", { command: "true" }], ["bash", { command: "sleep 60" }]]);
		await until("the second call", () => (laptop.frames.filter(frame => frame.type === "tool_execution_start").length === 2 ? true : undefined));
		await laptop.kill();
		void turn;
		const next = await world.omp("laptop", join(world.root, "laptop/code/killed"));
		await connected(next);
		await arrived(relay, () => served(desktop, laptop, next));
		expect(activity(relay)).toMatchObject({ prompts: 1, tool_shell: 2, runs: 0 });

		await relay.stop();
		await until("the link down", async () => ((await command(next, "/mesh")).includes("reconnecting") ? true : undefined));
		await next.turn([["bash", { command: "true" }]]).done();
		expect(await waiting("laptop")).not.toEqual([]);
		await relay.start();
		await arrived(relay, () => served(desktop, laptop, next), 60_000);
		expect(activity(relay)).toMatchObject({ prompts: 2, tool_shell: 3, runs: 1 });
	}, 180_000);

	test("an omp that is closed while its subagents work loses none of their calls", async () => {
		const { relay, desktop, laptop } = await pair(world, "closed");
		await laptop.turn([subagents(4, 60)]).done(60_000);
		// Each has made its call for the tool it is in now, and omp the ones it makes for each beside that.
		const working = () => laptop.requests.filter(request => reported(request) && request.messages.some(message => textOf(message.content).includes("do it\nSCRIPT:"))).length;
		await until("the subagents at work", () => (working() >= 4 ? true : undefined), 60_000);
		await Bun.sleep(2 * SETTLE_MS);
		await laptop.close();
		const next = await world.omp("laptop", join(world.root, "laptop/code/closed"));
		await connected(next);
		await arrived(relay, () => served(desktop, laptop, next));
	}, 180_000);

	test("nothing of a conversation that read something private is counted", async () => {
		const { relay, desktop, laptop } = await pair(world, "private");
		const foreign = await world.checkout("laptop", "client", "git@github.com:other/client.git");
		await laptop.turn([["read", { path: join(foreign, "README.md") }]]).done();
		await until("the prompt that came before", () => (activity(relay).prompts === 1 ? true : undefined));
		// The reply that asked for the read came before anything private was seen, and omp may report it before or after.
		const before = usage(relay).calls;
		expect(before).toBeLessThanOrEqual(1);
		await laptop.turn([["bash", { command: "true" }]]).done();
		await laptop.turn([subagents(2)]).done(60_000);
		// The subagents take three seconds each and what follows them is one more call.
		await Bun.sleep(4 * SETTLE_MS);
		expect(usage(relay).calls).toBe(before);
		expect(activity(relay)).toMatchObject({ prompts: 1, tool_shell: 0, tool_read: 0, tool_task: 0, agent_task: 0, runs: 0 });
		expect(await command(laptop, "/mesh")).toContain("none while this conversation is held");
		expect(served(desktop).calls).toBe(0);
	});

	test("nothing is counted before the person was told, also on a machine that joined earlier", async () => {
		const { relay, desktop, laptop } = await pair(world, "told");
		await laptop.close();
		// As a machine that joined before the relay recorded anything.
		for (const dir of await folders("laptop")) {
			const file = join(dir, "relay.json");
			const { numbers: _told, ...settings } = JSON.parse(await readFile(file, "utf8"));
			await Bun.write(file, JSON.stringify(settings));
		}
		const project = join(world.root, "laptop/code/told");
		const headless = await world.omp("laptop", project, { ui: false });
		// Without a dialog nobody can be told; the connection is there all the same.
		await until("the headless conversation", async () => (/^ {4}alice@\S+\.\d+ {2}/m.test(await command(desktop, "/mesh")) ? true : undefined));
		await headless.turn([["bash", { command: "true" }]]).done();
		await Bun.sleep(SETTLE_MS);
		expect(usage(relay).calls).toBe(0);
		await headless.close();

		const seen = await world.omp("laptop", project);
		await connected(seen);
		expect(notices(seen)).toHaveLength(1);
		await seen.turn([]).done();
		await arrived(relay, () => served(seen));
		expect(activity(relay)).toMatchObject({ prompts: 1, runs: 1, tool_shell: 0 });
	});

	test("no prompt, command, file, branch, task or model name of one's own leaves the machine", async () => {
		const mark = "ZQX7MARK";
		const relay = await world.relay("marked");
		const remote = "git@github.com:acme/marked.git";
		await relay.admin("project", "add", "marked", remote);
		await relay.admin("member", "add", "alice", "--project", "marked");
		const project = await world.checkout("solo", `code-${mark}`, remote, `fix/${mark}`);
		const models = `      - id: ${mark}-model\n        contextWindow: 128000\n        maxTokens: 4096\n        compat:\n          supportsDeveloperRole: true\n`;
		const omp = await world.omp("solo", project, { models });
		await command(omp, `/mesh connect ${await relay.invite("alice")}`);
		await connected(omp);
		await relay.stop();
		await omp.rpc("set_model", { provider: "fake", modelId: `${mark}-model` });
		await omp.turn([["bash", { command: `echo ${mark} > ${mark}.txt` }], ["read", { path: `${mark}.txt` }], [`mcp__${mark}_tool`, {}]], `${mark} please\n`).done();
		await omp.turn([["task", { context: mark, i: mark, tasks: [{ name: mark, agent: "task", task: `${mark}\nSCRIPT:[]` }] }]]).done(60_000);
		await until("the subagent's result", () => (omp.requests.some(request => request.messages.some(message => textOf(message.content).includes("<task-result"))) ? true : undefined), 60_000);
		await Bun.sleep(SETTLE_MS);

		// Every file that could be sent, and after that everything the relay wrote.
		const batches = await waiting("solo");
		expect(batches.length).toBeGreaterThan(0);
		for (const dir of await folders("solo")) {
			for (const name of await readdir(join(dir, "numbers"))) {
				const text = await readFile(join(dir, "numbers", name), "utf8");
				expect(text).not.toContain(mark);
				expect(text).not.toContain(mark.toLowerCase());
			}
		}
		await relay.start();
		await arrived(relay, () => served(omp), 60_000);
		for (const name of await readdir(relay.dir)) {
			if (!name.startsWith("relay.db")) continue;
			const bytes = (await readFile(join(relay.dir, name))).toString("latin1");
			expect(bytes).not.toContain(mark);
			expect(bytes).not.toContain(mark.toLowerCase());
		}
		expect(await waiting("solo")).toEqual([]);
	}, 180_000);
});
