/** When a message reaches the agent it was for, and what its sender is told. Each test has a relay and machines of its own. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RUNS_PER_SENDER } from "../../packages/protocol/src/limits";
import { type Omp, until } from "../harness/omp";
import { command, connected, heard, pair, peerMessages, World } from "./world";

let world: World;

beforeAll(async () => {
	world = await World.create();
});
afterEach(() => world.clear());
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

	test("an answer that comes while a slow hook holds up the end of a run enters once", async () => {
		// omp takes the answer from its queue, waits for the hook, and records the answer when the run goes on.
		const hook = join(world.root, "stop-hook.js");
		await Bun.write(hook, `export default pi => pi.on("session_stop", () => Bun.sleep(8000).then(() => undefined));\n`);
		const { laptop, desk } = await pair(world, "goes-on", { args: ["-e", hook] });
		const from = laptop.requests.length;
		await laptop.turn([["write", { path: `agent://${desk}`, content: "SIDEQ HOOK-MARK" }]]).started("write");
		await until("the answer", () => (heard(laptop, from).includes("SIDE-ANSWER") ? true : undefined));
		await until("the end of the run", async () => ((await laptop.rpc("get_state")).isStreaming ? undefined : true), 40_000);
		await laptop.turn([], "and now?\n").done(40_000);
		expect(peerMessages(laptop, "SIDE-ANSWER")).toBe(1);
	}, 120_000);

	test("a message to a busy agent joins its run at the next step, and makes nobody approve what it does then", async () => {
		const { desktop, laptop, lap } = await pair(world, "busy");
		const turn = laptop.turn([
			["bash", { command: "sleep 5" }],
			["bash", { command: "git push /dev/null/nowhere main" }],
		]);
		await turn.started("bash");
		const from = laptop.requests.length;
		expect((await write(desktop, lap, "BUSY-MARK hold the push")).isError).toBe(false);
		await turn.done();
		// The request that asked for the push had the message already.
		const pushing = laptop.requests[from];
		expect(JSON.stringify(pushing.messages)).toContain("BUSY-MARK");
		expect(heard(laptop, from)).toContain(header);
		expect(laptop.frames.slice(turn.mark).filter(frame => frame.type === "extension_ui_request" && frame.method === "confirm")).toEqual([]);
		// No side turn: the agent at work is the one that answers.
		expect(reading(laptop, from, "BUSY-MARK").without).toHaveLength(0);
		expect(peerMessages(laptop, "BUSY-MARK")).toBe(1);
	}, 60_000);

	test("an answer given in the person's name is not lost sight of when they fork or leave", async () => {
		const { desktop, laptop, lap } = await pair(world, "forked");
		await laptop.turn([], "hello\n").done();
		const answered = () => until("the answer waits", async () => ((await command(laptop, "/mesh")).includes("answered in your name") ? true : undefined));
		await write(desktop, lap, "SIDEQ FORK-MARK");
		await answered();
		await laptop.rpc("fork");
		const asks = (method: string) => laptop.frames.filter(frame => frame.type === "extension_ui_request" && frame.method === method).map(frame => String(frame.message));
		await until("the person is told", () => (asks("notify").some(text => text.includes("stay with the conversation before this one")) ? true : undefined));
		const fork = await until("the fork's address", async () => {
			const address = await connected(laptop);
			// As one that is there: `/mesh` also names who took the last messages.
			return address !== lap && (await command(desktop, "/mesh")).split("\n").some(line => line.startsWith(`    ${address} `)) ? address : undefined;
		});
		expect((await write(desktop, fork, "SIDEQ LEAVE-MARK")).text).toContain("Sent to");
		await answered();
		await command(laptop, "/mesh leave");
		expect(asks("confirm").at(-1)).toContain("will never enter this conversation");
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

	test("after sending an answer, a wait does not say that the one answered finished without replying", async () => {
		const { relay, desktop, laptop, desk, lap } = await pair(world, "followup");
		const turn = laptop.turn([
			["bash", { command: "sleep 3" }],
			// To omp's mesh this answers what arrived during the sleep; it asks something all the same.
			["write", { path: `agent://${desk}`, content: "JUST-NEWS and where is the source?" }],
			["wait", {}],
		]);
		await turn.started("bash");
		await write(desktop, lap, "JUST-NEWS what do you assume?");
		await until("the laptop has it", async () => ((await relay.admin("status")).includes(`→ ${lap}  granted`) ? true : undefined));
		await turn.done();
		expect(turn.outcomes()[2].text).toContain("No reply within");
	}, 60_000);

	test("when the one asked goes away, what the wait says comes with the truth about it", async () => {
		const { desktop, laptop, lap } = await pair(world, "gone");
		const asked = laptop.requests.length;
		const from = desktop.requests.length;
		const turn = desktop.turn([
			["write", { path: `agent://${lap}`, content: "STALL:30000 which port?" }],
			["wait", {}],
		]);
		await until("the laptop is answering", () => (laptop.requests.length > asked ? true : undefined));
		await turn.started("wait");
		await laptop.kill();
		await turn.done();
		expect(heard(desktop, from)).toContain(`\`${lap}\` is not connected at the moment`);
	}, 60_000);

	test("a progress note that waits is not reported as delivered", async () => {
		const { desktop, lap } = await pair(world, "progress");
		const from = desktop.requests.length;
		const out = await desktop.tool("write", { path: `agent://${lap}?progress`, content: "halfway there" });
		expect(out.text).toContain("A progress note waits there until alice types");
		expect(out.text).not.toContain("Delivered");
		await until("the sender hears that it is held", async () => {
			await desktop.turn([], "and?\n").done();
			return heard(desktop, from).includes(`Your message to ${lap} waits until alice types there`) ? true : undefined;
		});
	}, 60_000);

	test("after reading over ssh, the person can stop being asked about that host in this conversation", async () => {
		const { desktop, lap } = await pair(world, "overssh");
		await desktop.tool("read", { path: "ssh://build-box/etc/hostname" });
		const turn = desktop.turn([["write", { path: `agent://${lap}`, content: "JUST-NEWS first" }]]);
		const ask = await desktop.frame("the question", turn.mark, frame => frame.type === "extension_ui_request" && frame.method === "select");
		const options = (ask.options as (string | { value?: string; label?: string })[]).map(one => (typeof one === "string" ? one : (one.value ?? one.label ?? "")));
		expect(options[1]).toBe("Send it, and stop asking about ssh://build-box in this conversation");
		desktop.send({ type: "extension_ui_response", id: ask.id, value: options[1] });
		await turn.done();
		// Neither the next send nor another read of that host asks.
		await desktop.tool("read", { path: "ssh://build-box/etc/os-release" });
		expect((await write(desktop, lap, "JUST-NEWS second")).text).toContain(`Sent to ${lap}`);
		expect(desktop.frames.filter(frame => frame.type === "extension_ui_request" && frame.method === "select")).toHaveLength(1);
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
