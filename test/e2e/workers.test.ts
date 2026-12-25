/**
 * With nine subagents at work omp moves some to worker threads. Each of those reads this process's agent registry, a
 * teammate included, through a bridge, and loads its own copy of the plugin.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isolatedEnv, type Omp, until } from "../harness/omp";
import { findTern, type NativeOmp, startNativeOmp } from "../harness/tern";
import { command, connected, heard, OMP, PATH, PLUGIN, pair, WEB_APP, World } from "./world";

const THREADS = join(import.meta.dir, "../harness/threads.ts");
/** omp takes its first worker with the ninth subagent running at once. */
const COUNT = 12;

const TERN = findTern(PATH);

let world: World;
beforeAll(async () => {
	world = await World.create({ here: true });
});
afterEach(() => world.tell());
afterAll(() => world?.close());

/** One call of `task` that starts `count` subagents at once; each makes these calls and ends. */
const spawn = (steps: [string, object][], count = COUNT, name = "Probe"): [string, object] => [
	"task",
	{ context: "probe", i: "x", tasks: Array.from({ length: count }, (_, n) => ({ name: `${name}${n}`, solutionSpace: "one", task: `do it\nSCRIPT:${JSON.stringify(steps)}` })) },
];

/** What omp told the main agent of its subagents, once it has told of every one. */
async function results(requests: () => string, count = COUNT) {
	return until(
		"every subagent to end",
		() => {
			const ended = new Map([...requests().matchAll(/<task-result id="(\w+)" agent="task" status="([^"]+)"/g)].map(([, id, status]) => [id, status]));
			return ended.size === count ? ended : undefined;
		},
		60_000,
	);
}

interface Call {
	agent: string;
	worker: boolean;
	tool: string;
}

/** Every tool call a subagent made: which one, on which thread, and which tool. */
async function calls(log: string): Promise<Call[]> {
	return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line): Call => JSON.parse(line));
}

/** What the subagents themselves read back from their calls. */
const toolResults = (omp: Omp) => omp.requests.flatMap(request => request.messages.filter(message => message.role === "tool").map(message => JSON.stringify(message.content))).join("\n");

/** Two machines of one person; the laptop, whose omp runs the subagents, logs the thread of each of their calls. */
async function machines(project: string) {
	const log = join(world.root, `${project}.threads.jsonl`);
	const { desktop, desk, laptop } = await pair(world, project, { args: ["-e", THREADS], env: { THREAD_LOG: log } });
	return { desktop, desk, laptop, log };
}

/** Whether `/mesh` on `omp` lists the conversation at `address`. */
const lists = async (omp: Omp, address: string) => (await command(omp, "/mesh")).split("\n").some(line => line.startsWith(`    ${address} `));

describe("subagents on worker threads", () => {
	test("twelve start and finish with a teammate there, and none of them writes past the main agent", async () => {
		const { desktop, desk, laptop, log } = await machines("crowd");
		const steps: [string, object][] = [
			["bash", { command: "sleep 3" }],
			["read", { path: "agent://peers" }],
			["read", { path: `agent://${desk}` }],
			["read", { path: `history://${desk}` }],
			["write", { path: `agent://${desk}`, content: "FROM-A-SUBAGENT" }],
		];
		const from = desktop.requests.length;
		await laptop.turn([spawn(steps)]).done(60_000);
		const ended = await results(() => heard(laptop));
		expect([...new Set(ended.values())]).toEqual(["completed"]);
		expect((await calls(log)).some(call => call.worker && call.tool === "write")).toBe(true);
		const read = toolResults(laptop);
		expect(read).not.toContain("across threads");
		// Reading a teammate and writing to one, both from a subagent.
		expect(read).toContain("Only the main agent writes to teammates");
		expect(read).toContain("only the main agent writes to teammates");
		expect(read).not.toContain("Ask it with `write`");
		await Bun.sleep(1000);
		expect(heard(desktop, from)).not.toContain("FROM-A-SUBAGENT");
	});

	test("twelve finish while a teammate joins and another leaves", async () => {
		const { desktop, desk, laptop, log } = await machines("moving");
		const dir = await world.checkout("desktop", "newcomer", "git@github.com:acme/moving.git");
		const steps: [string, object][] = [
			["bash", { command: "sleep 6" }],
			["read", { path: "agent://peers" }],
			["bash", { command: "sleep 3" }],
			["read", { path: "agent://peers" }],
		];
		await laptop.turn([spawn(steps)]).done(60_000);
		// Not the calls: on a busy machine the first subagent makes its second before the last one makes its first.
		await until("subagents at work", async () => (new Set((await calls(log).catch(() => [])).map(call => call.agent)).size === COUNT ? true : undefined), 60_000);
		const second = await world.omp("desktop", dir);
		const joined = await connected(second);
		await until("the laptop sees the newcomer", async () => ((await lists(laptop, joined)) ? true : undefined));
		await desktop.close();
		await until("the laptop sees the other gone", async () => ((await lists(laptop, desk)) ? undefined : true));
		const ended = await results(() => heard(laptop));
		expect([...new Set(ended.values())]).toEqual(["completed"]);
		expect((await calls(log)).some(call => call.worker)).toBe(true);
		expect(toolResults(laptop)).not.toContain("across threads");
		await second.close();
	});

	test("what they read there hides the conversation's branch, and stops no message", async () => {
		const { desk, laptop, log } = await machines("guarded");
		const foreign = await world.checkout("laptop", "client", "git@github.com:other/client.git");
		// Another session of the same machine and relay.
		const beside = await world.omp("laptop", join(world.root, "laptop/code/guarded"));
		await connected(beside);
		// With eight at work on the main thread, omp puts the next four on a worker: what is seen of them happens there.
		await laptop.turn([spawn([["bash", { command: "sleep 8" }]], 8, "Filler")]).done(60_000);
		await until("eight at work", async () => ((await calls(log).catch(() => [])).length === 8 ? true : undefined));
		const four: [string, object][] = [
			["read", { path: join(foreign, "README.md") }],
			["write", { path: `agent://${beside.pid}`, content: "from a worker" }],
		];
		await laptop.turn([spawn(four, 4, "Guarded")]).done(60_000);
		await results(() => heard(laptop));
		const reads = (await calls(log)).filter(call => call.tool === "read");
		expect(reads).toHaveLength(4);
		expect(reads.every(call => call.worker)).toBe(true);
		await until("the other session to read a subagent's message", () => (heard(beside).includes("from a worker") ? true : undefined));
		// What a subagent read counts for the conversation, and its next send goes out unasked.
		expect(await command(laptop, "/mesh")).toContain("This conversation read something of github.com/other/client, which is somebody else's");
		const turn = laptop.turn([["write", { path: `agent://${desk}`, content: "after the subagents" }]]);
		await turn.done();
		expect(turn.outcomes()[0].text).toContain(`Sent to ${desk}`);
		expect(laptop.frames.filter(frame => frame.type === "extension_ui_request" && frame.method === "select")).toEqual([]);
	});

	test.skipIf(!TERN)("twelve finish in Tern, where omp draws them, with a teammate there", async () => {
		const relay = await world.relay("native");
		await relay.admin("project", "add", "web-app", WEB_APP);
		await relay.admin("member", "add", "alice", "--project", "web-app");
		const desktop = await world.omp("desktop", await world.checkout("desktop", "web-app", WEB_APP));
		await command(desktop, `/mesh connect ${await relay.invite("alice")}`);
		await connected(desktop);
		const code = /ompm1:\S+/.exec(await command(desktop, "/mesh connect"))?.[0];
		const project = await world.checkout("window", "web-app", WEB_APP);
		const joining = await world.omp("window", project);
		await command(joining, `/mesh connect ${code}`);
		await connected(joining);
		await joining.close();

		const machine = join(world.root, "window");
		const log = join(world.root, "window.threads.jsonl");
		let native: NativeOmp | undefined;
		try {
			native = await startNativeOmp({ tern: TERN!, omp: OMP, machine, project, extension: PLUGIN, args: ["-e", THREADS], env: { ...isolatedEnv(machine, PATH), THREAD_LOG: log } });
			await native.shows(/mesh web-app · 1 /);
			await native.submit(`SCRIPT:${JSON.stringify([spawn([["bash", { command: "sleep 3" }]])])}`);
			const ended = await results(() => heard(native!));
			expect([...new Set(ended.values())]).toEqual(["completed"]);
			expect((await calls(log)).some(call => call.worker)).toBe(true);
			await native.alive();
		} finally {
			await native?.quit();
		}
	});
});
