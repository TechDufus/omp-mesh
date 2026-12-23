import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ClientFrame, ClientFrameOf } from "@omp-mesh/protocol";
import { Meter, publicModel, SIDE_PURPOSE, type Target } from "../src/meter";
import { Courier, Tally, today } from "../src/numbers";

const root = await mkdtemp(join(tmpdir(), "mesh-numbers-"));
afterAll(() => rm(root, { recursive: true, force: true }));
const relayDir = () => mkdtemp(join(root, "relay-"));

/** A courier whose frames are collected. */
function courier(dir: string) {
	const sent: ClientFrameOf<"usage">[] = [];
	const send = (frame: ClientFrame) => {
		if (frame.t === "usage") sent.push(frame);
		return true;
	};
	return { sent, courier: new Courier(dir, send) };
}

const HOUR = 3_600_000;
const NOON = Math.floor(1_800_000_000_000 / HOUR) * HOUR;

describe("batches", () => {
	test("one is repeated unchanged until the relay confirms it, and only then does the next one leave", async () => {
		const dir = await relayDir();
		const tally = new Tally();
		tally.add(dir, ["api"], { prompts: 1 }, NOON);
		tally.freeze();
		tally.add(dir, ["api"], { prompts: 1 }, NOON + 1000);
		tally.freeze();
		const { sent, courier: one } = courier(dir);
		one.flush(NOON + 2000);
		one.flush(NOON + 3000);
		expect(sent).toHaveLength(1);
		// No answer for a minute: the same numbers again.
		one.flush(NOON + 63_000);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toEqual({ ...sent[0], age_s: 63 });
		one.confirmed(sent[0].instance, sent[0].seq);
		expect(sent.at(-1)).toMatchObject({ instance: sent[0].instance, seq: 2, prompts: 1 });
	});

	test("one covers one clock hour and one set of projects", async () => {
		const dir = await relayDir();
		const tally = new Tally();
		tally.add(dir, ["api"], { prompts: 1 }, NOON - 1000);
		tally.add(dir, ["api"], { prompts: 1 }, NOON);
		tally.add(dir, ["api", "web"], { prompts: 1 }, NOON + 1);
		tally.freeze();
		const { sent, courier: one } = courier(dir);
		one.flush(NOON + 2);
		one.confirmed(sent[0].instance, 1);
		one.confirmed(sent[0].instance, 2);
		expect(sent.map(batch => [batch.seq, batch.projects, batch.prompts])).toEqual([
			[1, ["api"], 1],
			[2, ["api"], 1],
			[3, ["api", "web"], 1],
		]);
	});

	test("what a process that is gone was still adding up is sent by another", async () => {
		const dir = await relayDir();
		const tally = new Tally();
		tally.add(dir, ["api"], { tool: "shell" }, NOON);
		const { sent, courier: one } = courier(dir);
		// Its writer is at work: left to it.
		one.flush(NOON + 1000);
		expect(sent).toEqual([]);
		const [name] = (await readdir(join(dir, "numbers"))).filter(file => file.endsWith(".open"));
		const file = join(dir, "numbers", name);
		await writeFile(file, JSON.stringify({ ...(await Bun.file(file).json()), pid: 2 ** 30 }));
		one.flush(NOON + 2000);
		expect(sent).toMatchObject([{ seq: 1, tools: [{ kind: "shell", n: 1 }] }]);
		// Should its writer live after all, it goes on with the next number and nothing twice.
		tally.add(dir, ["api"], { tool: "read" }, NOON + 3 * HOUR);
		tally.freeze();
		one.confirmed(sent[0].instance, 1);
		expect(sent.at(-1)).toMatchObject({ seq: 2, tools: [{ kind: "read", n: 1 }] });
	});

	test("what the relay forbids is dropped, and what it will take later is kept", async () => {
		const dir = await relayDir();
		const tally = new Tally();
		tally.add(dir, ["api"], { prompts: 1 }, NOON);
		tally.freeze();
		const { sent, courier: one } = courier(dir);
		one.flush(NOON);
		one.refused(sent[0].instance, "unvouched");
		one.flush(NOON + 120_000);
		expect(sent).toHaveLength(1);
		one.reset();
		one.flush(NOON + 120_000);
		expect(sent).toHaveLength(2);
		one.refused(sent[0].instance, "forbidden");
		one.reset();
		one.flush(NOON + 240_000);
		expect(sent).toHaveLength(2);
		expect((await readdir(join(dir, "numbers"))).filter(file => file.endsWith(".json"))).toEqual([]);
	});
});

interface Entry {
	id: string;
	purpose: string;
	input: number;
}

/** What the meter reads of omp's context: the session's journal and the price of a model. */
function context(entries: Entry[], session = "s1"): ExtensionContext {
	const usage = (input: number) => ({ input, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } });
	return {
		agent: { kind: "main", name: "main" },
		modelRegistry: { find: () => undefined },
		sessionManager: {
			getSessionId: () => session,
			getEntries: () => entries.map(({ id, purpose, input }) => ({ type: "model_usage", id, timestamp: "2026-01-01T00:00:00Z", purpose, provider: "acme", model: "house", usage: usage(input) })),
		},
	} as unknown as ExtensionContext;
}

function meter(dir: string, caused = false) {
	const failures: unknown[] = [];
	const target: Target = { dir, projects: ["api"], caused };
	const one = new Meter(
		() => target,
		error => failures.push(error),
	);
	const sent = () => {
		one.tally.freeze();
		const collected = courier(dir);
		collected.courier.flush();
		return collected.sent[0];
	};
	return { meter: one, failures, sent };
}

describe("what is counted", () => {
	test("a journaled call counts once, in a fork too, and never one the reply already counted or an earlier session made", async () => {
		const { meter: one, sent } = meter(await relayDir());
		const old = { id: "a", purpose: "title", input: 10 };
		one.baseline(context([old]));
		const entries = [old, { id: "b", purpose: "compaction:soft", input: 20 }, { id: "c", purpose: "discarded-turn", input: 40 }, { id: "d", purpose: SIDE_PURPOSE, input: 80 }];
		one.scan(context(entries));
		one.scan(context(entries, "fork"));
		const batch = sent();
		expect(batch.models.map(model => [model.caused, model.calls, model.input])).toEqual([
			[false, 1, 20],
			[true, 1, 80],
		]);
		expect(batch.models.every(model => model.model === "other" && model.unpriced === 1)).toBe(true);
	});

	test("omp going on by itself is one run; a message starts a run or joins one", async () => {
		const { meter: one, sent } = meter(await relayDir());
		one.prompt();
		one.runStarted(NOON);
		one.message();
		one.message();
		one.runEnded(true, NOON + 2000);
		one.runStarted(NOON + 10_000);
		one.runEnded(false, NOON + 13_000);
		one.message();
		one.runStarted(NOON + 20_000);
		one.runEnded(false, NOON + 21_000);
		expect(sent()).toMatchObject({ prompts: 1, runs: 2, run_s: 6, joined: 1, started: 1 });
	});

	test("a count that cannot be written fails nothing else", () => {
		const { meter: one, failures } = meter("/dev/null/nowhere");
		one.tool("bash");
		expect(failures).toHaveLength(1);
	});

	test("only a model of omp's own catalog is named", () => {
		expect(publicModel("anthropic", "claude-sonnet-4-5")).toBe("anthropic/claude-sonnet-4-5");
		// A provider or a model a person set up may be named after a client.
		expect(publicModel("acme-proxy", "claude-sonnet-4-5")).toBe("other");
		expect(publicModel("anthropic", "acme-tuned")).toBe("other");
	});

	test("today's numbers are those of every omp of this machine", async () => {
		const dir = await relayDir();
		const [first, second] = [new Tally(), new Tally()];
		const call = { model: "other", caused: false, input: 5, output: 2, cache_read: 1, cache_write: 0, cost_microusd: 0, unpriced: 1 };
		first.add(dir, ["api"], { prompts: 1 });
		first.add(dir, ["api"], { call });
		second.add(dir, ["web"], { call });
		expect(today(dir)).toMatchObject({ prompts: 1, calls: 2, input: 10, cached: 2, unpriced: 2 });
	});
});
