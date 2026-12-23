/**
 * Where each model call of a real isolated omp shows up, and which source has it exactly once. Every request to the fake
 * model reports an input count of its own, so each observation names the request it is of. `bun run probe:usage`.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { textOf } from "../../test/harness/fake-provider";
import { isolatedEnv, type Omp, type StartOptions, startOmp, until } from "../../test/harness/omp";
import { findTern, startNativeOmp } from "../../test/harness/tern";

const path = process.env.PATH!.split(":").filter(dir => !dir.includes("node_modules")).join(":");
const binary = process.env.OMP_BIN ?? Bun.which("omp", { PATH: path })!;
const EXTENSION = join(import.meta.dir, "usage-extension.ts");

interface Seen {
	event: string;
	pid: number;
	id?: string;
	main: boolean;
	agent?: string;
	session?: string;
	at?: string;
	purpose?: string;
	provider?: string;
	model?: string;
	stopReason?: string;
	willContinue?: boolean;
	awaitingAsyncWork?: boolean;
	source?: string;
	start?: string;
	tool?: string;
	details?: unknown;
	usage?: { input: number; output: number; cacheRead: number; cost: { total: number } };
	[key: string]: unknown;
}

const root = await mkdtemp("/var/tmp/omp-mesh-usage-");
const log = join(root, "usage.jsonl");
const served: { pid: number; input: number; step: string; who: string }[] = [];

const read = async (): Promise<Seen[]> => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Seen);

async function start(name: string, options: StartOptions = {}) {
	const project = join(root, name);
	await mkdir(project, { recursive: true });
	return startOmp([binary], root, name, path, EXTENSION, "openai-completions", "supportsDeveloperRole: true", {
		project,
		control: false,
		...options,
		env: { USAGE_LOG: log, ...options.env },
	});
}

/** Runs one step and keeps the requests it made, with what they were for. */
async function run(omp: Omp, name: string, work: () => Promise<unknown>, quiet = 1500) {
	const from = omp.requests.length;
	await work();
	for (let last = -1; last !== omp.requests.length; ) {
		last = omp.requests.length;
		await Bun.sleep(quiet);
	}
	for (const request of omp.requests.slice(from)) {
		const last = textOf(request.messages.at(-1)?.content);
		served.push({ pid: omp.pid, input: request.served?.input ?? -1, step: name, who: `${request.messages.length} messages, last ${JSON.stringify(last.slice(0, 40))}` });
	}
}

const prompt = (omp: Omp, message: string) => async () => {
	const turn = omp.turn([], `${message}\n`);
	await turn.done(90_000);
};
const script = (omp: Omp, steps: [string, object][]) => () => omp.turn(steps).done(90_000);
const slash = (omp: Omp, text: string) => async () => {
	omp.send({ id: crypto.randomUUID(), type: "prompt", message: text });
};

const PRICED = "      - id: priced-model\n        contextWindow: 128000\n        maxTokens: 4096\n        cost:\n          input: 3\n          output: 15\n          cacheRead: 0.3\n          cacheWrite: 3.75\n        compat:\n          supportsDeveloperRole: true\n";
const tasks = Array.from({ length: 12 }, (_, n) => ({ name: `Sub${n}`, solutionSpace: "one", task: `do it\nSCRIPT:${JSON.stringify([["bash", { command: "sleep 3" }]])}` }));

const first = await start("main", { config: "compaction:\n  keepRecentTokens: 1\n", models: PRICED });
await run(first, "plain run, two tool calls", script(first, [["bash", { command: "true" }], ["read", { path: "agent://peers" }]]));
await run(first, "twelve subagents", script(first, [["task", { context: "probe", i: "x", tasks }]]), 6000);
await run(first, "side turn of an extension", slash(first, "/probe-side"));
await run(first, "btw", () => first.rpc("btw", { question: "SIDEQ by the person" }));
await run(first, "compaction", () => first.rpc("compact"));
await run(first, "http 529 once", prompt(first, "FAULT:http:a go on"), 5000);
await run(first, "stream cut once, usage reported", prompt(first, "FAULT:cut:b go on"), 8000);
await run(first, "empty reply once", prompt(first, "FAULT:empty:c go on"), 5000);
await run(first, "priced model", async () => {
	await first.rpc("set_model", { provider: "fake", modelId: "priced-model" });
	await first.turn([]).done();
});
await run(first, "catalog", slash(first, "/probe-catalog"));
await run(first, "fork", async () => {
	await first.rpc("fork");
	await first.turn([]).done();
});
await first.close();

const resumed = await start("main", { models: PRICED, args: ["--continue"] });
await run(resumed, "resume", script(resumed, []));
await run(resumed, "resume scan", slash(resumed, "/probe-scan"));
await resumed.close();

const advised = await start("advised", { config: "  advisor: fake/fake-model\nadvisor:\n  enabled: true\n" });
await run(advised, "advisor", script(advised, [["bash", { command: "true" }]]), 6000);
await advised.close();

// omp names a conversation by a call of its own only where somebody sees the title: in its native interface.
const tern = findTern(path);
let titles: string[] = [];
if (tern) {
	const machine = join(root, "native");
	const project = join(root, "native-project");
	await mkdir(project, { recursive: true });
	const before = (await read()).length;
	const native = await startNativeOmp({ tern, omp: binary, machine, project, extension: EXTENSION, env: { ...isolatedEnv(machine, path), USAGE_LOG: log } });
	try {
		await native.shows("fake-model");
		await native.submit("Sketch the plan for moving the billing service to the new queue");
		await until("the reply", async () => (await read()).slice(before).find(one => one.event === "agent_end"), 30_000);
		await Bun.sleep(3000);
		await native.submit("/probe-scan");
		await Bun.sleep(1500);
		const added = (await read()).slice(before);
		titles = added.filter(one => one.event === "message_end" || one.event === "model_usage").map(one => `${one.event}${one.purpose ? `(${one.purpose})` : ""} input=${one.usage!.input}`);
		titles.unshift(`requests served: ${native.requests.map(request => request.served?.input).join(", ")}`);
	} finally {
		await native.quit();
	}
}

const seen = await read();
const by = (event: string) => seen.filter(one => one.event === event);
const where = (pid: number, input: number) =>
	seen
		.filter(one => one.pid === pid && (one.event === "message_end" || one.event === "model_usage" || one.event === "side_result") && one.usage?.input === input)
		.map(one => `${one.event}${one.purpose ? `(${one.purpose})` : ""}@${one.agent}${one.main ? "" : "/worker"}`);

console.log(`omp: ${Bun.spawnSync([binary, "--version"]).stdout.toString().trim()}\n`);
console.log("=== each request of the fake model, and where it showed");
for (const { pid, input, step, who } of served) console.log(`${String(input).padStart(4)} ${step.padEnd(34)} ${where(pid, input).join(" + ") || "NOWHERE"}   [${who}]`);
console.log("\n=== observations without a request");
const known = new Set(served.map(one => `${one.pid} ${one.input}`));
for (const one of seen) {
	if ((one.event === "message_end" || one.event === "model_usage") && !known.has(`${one.pid} ${one.usage!.input}`)) console.log(`  pid ${one.pid} ${one.event} ${one.purpose ?? ""} ${one.agent} input=${one.usage!.input} output=${one.usage!.output} stop=${one.stopReason}`);
}
console.log(`\n=== native interface, one prompt\n  ${tern ? titles.join("\n  ") : "no tern: titles not tried"}`);
console.log("\n=== cost by model");
for (const one of by("message_end")) if (one.usage!.cost.total > 0) console.log(`  ${one.model} ${one.usage!.cost.total}`);
console.log(`  unpriced message_end: ${by("message_end").filter(one => one.usage!.cost.total === 0).length}`);
console.log("\n=== catalog", JSON.stringify(by("catalog")[0]));
console.log("\n=== input events", JSON.stringify(by("input").map(one => [one.source, one.agent, one.start])));
console.log("\n=== agent_end (main)", JSON.stringify(by("agent_end").filter(one => one.agent === "main").map(one => [one.willContinue ?? false, one.awaitingAsyncWork ?? false])));
console.log("\n=== session events per agent kind and thread");
const events = new Map<string, number>();
for (const one of seen) {
	const key = `${one.event} ${one.agent} ${one.main ? "main-thread" : "worker"}`;
	events.set(key, (events.get(key) ?? 0) + 1);
}
for (const [key, count] of [...events].sort()) console.log(`  ${key}: ${count}`);
console.log("\n=== task result details", JSON.stringify(by("task_result")[0]?.details)?.slice(0, 900));
const written = new Set(by("model_usage").filter(one => one.pid === first.pid).map(one => one.id));
const reloaded = by("model_usage").filter(one => one.pid === resumed.pid && one.at === "session_start");
console.log(`\n=== resume: ${reloaded.length} model_usage entries already there at session_start, ${reloaded.filter(one => written.has(one.id)).length} with the id the first omp saw`);
if (!process.env.KEEP) await rm(root, { recursive: true, force: true });
else console.log(root);
