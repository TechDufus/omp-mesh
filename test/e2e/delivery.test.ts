/** When a message reaches the agent it was for, and what its sender is told. Each test has a relay and machines of its own. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RUNS_PER_SENDER } from "../../packages/protocol/src/limits";
import { type Omp, until } from "../harness/omp";
import { command, heard, pair, peerMessages, World } from "./world";

let world: World;

beforeAll(async () => {
	world = await World.create();
});
afterAll(() => world?.close());

/** What the asking model reads as the result of its `write`. */
const write = (omp: Omp, to: string, content: string) => omp.tool("write", { path: `agent://${to}`, content });

/** The model requests since `from` that hold `marker`, split by whether tools were on offer. */
function reading(omp: Omp, from: number, marker: string) {
	const requests = omp.requests.slice(from).filter(request => JSON.stringify(request.messages).includes(marker));
	return { withTools: requests.filter(request => (request.tools ?? []).length > 0), without: requests.filter(request => (request.tools ?? []).length === 0) };
}

const header = "[omp-mesh] From an agent on your own machine";

/** Asks and waits, again and again, until the model is told `fact`: how long that round took and what its `wait` said. */
async function askUntilHeld(omp: Omp, to: string, fact: string) {
	const from = omp.requests.length;
	// Each question and each answer is a run, so the limit is met before this many questions.
	for (let n = 1; n <= RUNS_PER_SENDER; n++) {
		const began = Date.now();
		const turn = omp.turn([
			["write", { path: `agent://${to}`, content: `SIDEQ question ${n}` }],
			["wait", {}],
		]);
		await turn.done();
		if (heard(omp, from).includes(fact)) return { ms: Date.now() - began, wait: turn.outcomes()[1].text };
	}
	throw new Error(`never told: ${fact}`);
}

describe("delivery", () => {
	test("an idle agent is answered for beside its conversation, and has both when its person next types", async () => {
		const { desktop, laptop, lap } = await pair(world, "idle");
		const asked = laptop.requests.length;
		const from = desktop.requests.length;
		await write(desktop, lap, "SIDEQ the staging port changed to 6123. Which test runner does the client use?");
		await until("the answer", () => (heard(desktop, from).includes("SIDE-ANSWER") ? true : undefined));
		// The one who asked knows what kind of answer it is.
		expect(heard(desktop, from)).toContain("[Automatic answer, written without tools; the agent working there may not know of it.]\nSIDE-ANSWER");
		expect(reading(laptop, asked, "6123").withTools).toHaveLength(0);
		expect(JSON.stringify(await laptop.rpc("get_messages"))).not.toContain("6123");

		const typed = laptop.requests.length;
		await laptop.turn([], "what port is staging on now?\n").done();
		const read = heard(laptop, typed);
		expect(read).toContain(header);
		expect(read).toContain("answered automatically, in your name and without tools");
		expect(read).toContain("> SIDE-ANSWER");
		expect(read).toContain("the staging port changed to 6123");
		await laptop.turn([], "and again\n").done();
		expect(peerMessages(laptop, "staging port changed")).toBe(1);
	}, 60_000);

	test("a message to a busy agent joins its run at the next step, with the push gate up before the model acts on it", async () => {
		const { desktop, laptop, lap } = await pair(world, "busy");
		const turn = laptop.turn([
			["bash", { command: "sleep 5" }],
			["bash", { command: "git push origin main" }],
		]);
		await turn.started("bash");
		const from = laptop.requests.length;
		expect((await write(desktop, lap, "BUSY-MARK hold the push")).isError).toBe(false);
		const ask = await laptop.frame("the question", turn.mark, frame => frame.type === "extension_ui_request" && frame.method === "confirm");
		expect(String(ask.message)).toContain("git push origin main");
		// The request that asked for the push had the message already.
		expect(heard(laptop, from)).toContain(header);
		expect(heard(laptop, from)).toContain("BUSY-MARK");
		laptop.send({ type: "extension_ui_response", id: ask.id, confirmed: false });
		await turn.done();
		// No side turn: the agent at work is the one that answers.
		expect(reading(laptop, from, "BUSY-MARK").without).toHaveLength(0);
		expect(peerMessages(laptop, "BUSY-MARK")).toBe(1);
	}, 60_000);

	test("a message that arrives as a run ends starts no run with tools", async () => {
		const { desktop, laptop, lap } = await pair(world, "ending");
		const from = laptop.requests.length;
		const turn = laptop.turn([], "STALL:4000\n");
		await until("the last reply is streaming", () => (laptop.requests.length > from ? true : undefined));
		const asked = desktop.requests.length;
		await write(desktop, lap, "SIDEQ RACE-MARK still there?");
		await turn.done();
		await until("the answer", () => (heard(desktop, asked).includes("SIDE-ANSWER") ? true : undefined));
		// Nothing says that no run follows.
		await Bun.sleep(1500);
		expect(reading(laptop, from, "RACE-MARK").withTools).toHaveLength(0);
		const typed = laptop.requests.length;
		await laptop.turn([], "anything new?\n").done();
		expect(heard(laptop, typed)).toContain("RACE-MARK");
	}, 60_000);

	test("a message omp still holds when the person presses Esc starts no run", async () => {
		// The person's Esc, at the worst moment: the message has been given to omp and no step of the run has read it.
		const esc = join(world.root, "esc.js");
		const text = `export default pi => pi.on("tool_result", (event, ctx) => { if (JSON.stringify(event.content).includes("ESC-NOW")) ctx.abort(); });\n`;
		await (world.laptop ? world.laptop.write(esc, text) : Bun.write(esc, text));
		const { relay, desktop, laptop, lap } = await pair(world, "escape", { args: ["-e", esc] });
		const turn = laptop.turn([
			["bash", { command: "sleep 4; echo ESC-NOW" }],
			["bash", { command: "echo the run went on" }],
		]);
		await turn.started("bash");
		const from = laptop.requests.length;
		await write(desktop, lap, "SIDEQ ESC-MARK still there?");
		await until("the laptop has it", async () => ((await relay.admin("status")).includes(`→ ${lap}  granted`) ? true : undefined));
		await turn.done();
		await laptop.frame("the refusal", turn.mark, frame => frame.method === "notify" && String(frame.message).includes("was not allowed to start a new one"));
		// Nothing says that no run follows.
		await Bun.sleep(1500);
		// It was given to the run, so no side turn either; and no model call of any kind read it.
		expect(reading(laptop, from, "ESC-MARK")).toEqual({ withTools: [], without: [] });
		expect(laptop.frames.slice(turn.mark).filter(frame => frame.type === "tool_execution_start")).toHaveLength(1);
		const typed = laptop.requests.length;
		await laptop.turn([], "anything new?\n").done();
		expect(heard(laptop, typed)).toContain("ESC-MARK");
		expect(peerMessages(laptop, "ESC-MARK")).toBe(1);
	}, 60_000);

	test("an open wait ends on the reply, though it comes from another address than the one asked", async () => {
		const { desktop } = await pair(world, "waiting");
		const from = desktop.requests.length;
		// The answer takes long enough that the wait is open when it comes.
		const turn = desktop.turn([
			["write", { path: "agent://alice@waiting", content: "STALL:2000 which port?" }],
			["wait", {}],
			["wait", {}],
		]);
		await turn.done();
		expect(heard(desktop, from)).toContain("MAIN-END");
		for (const outcome of turn.outcomes()) expect(outcome.text).not.toContain("without replying");
	}, 60_000);

	test("over the limit the question is held, and the asker's wait ends at once saying why", async () => {
		const { desktop } = await pair(world, "limits");
		const held = await askUntilHeld(desktop, "alice@limits", "types there, because the limit on messages between agents was reached");
		expect(held.ms).toBeLessThan(10_000);
		expect(held.wait).not.toContain("without replying");
	}, 90_000);

	test("an answer over the limit is held, and the wait that is open for it ends at once saying why", async () => {
		const { relay, desktop, lap } = await pair(world, "answers");
		// One run that asks for no answer, so that the run over the limit is an answer and not a question.
		await write(desktop, lap, "JUST-NEWS one run more");
		await until("it is counted", async () => ((await relay.admin("status")).includes(`→ ${lap}  held`) ? true : undefined));
		const held = await askUntilHeld(desktop, "alice@answers", "has arrived but waits, because of the limit on messages between agents");
		expect(held.ms).toBeLessThan(10_000);
		expect(held.wait).not.toContain("without replying");
		const typed = desktop.requests.length;
		await desktop.turn([], "and the answer?\n").done();
		expect(heard(desktop, typed)).toContain("SIDE-ANSWER");
	}, 90_000);

	test("a write to another person fails saying that this is switched off, in omp's own words nowhere", async () => {
		const { relay, desktop } = await pair(world, "people");
		await relay.admin("member", "add", "bob", "--project", "people");
		for (const to of ["bob@people", "anyone@people", "bob@laptop.1"]) {
			const out = await write(desktop, to, "hello");
			expect(out.isError).toBe(true);
			expect(out.text).toContain("messages between different people are switched off");
			expect(out.text).not.toContain("Unknown agent");
		}
		// A conversation with no relay says that, not that nobody of this name runs.
		const outside = await world.omp("desktop", await world.checkout("desktop", "elsewhere"));
		const out = await write(outside, "alice@people", "hello");
		expect(out.text).toContain("not connected to a relay");
	}, 60_000);

	test("a teammate's history is said to be remote, to the model and on the person's screen", async () => {
		const { desktop, lap } = await pair(world, "screen");
		for (const path of [`history://${lap}`, `agent://${lap}`]) {
			const turn = desktop.turn([["read", { path }]]);
			await turn.done();
			const [shown] = turn.outcomes();
			expect(shown.text).toContain("is a conversation on another machine");
			// omp's card draws what `details` hold in place of the text where they can.
			expect(JSON.stringify(shown.details ?? {})).not.toContain("parked");
		}
	}, 60_000);

	test("a message too large once encoded is refused at once, and the connection stays", async () => {
		const { desktop, lap } = await pair(world, "large");
		// 12 KiB of body, six times that as JSON.
		const out = await write(desktop, lap, "\u0001".repeat(12_000));
		expect(out.isError).toBe(true);
		expect(out.text).toContain("too large once encoded");
		expect((await write(desktop, lap, "JUST-NEWS still connected")).text).toContain(`Sent to ${lap}`);
		expect(await command(desktop, "/mesh")).toContain(": connected as ");
	}, 60_000);
});
