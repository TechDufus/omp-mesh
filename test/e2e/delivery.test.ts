/** When a message reaches the agent it was for, and what its sender is told. Each test has a relay and machines of its own. */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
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

/** The person of this machine sets a limit of `runs` an hour, and opens omp there again in the same checkout. */
async function limited(machine: "desktop" | "laptop", omp: Omp, project: string, runs: number): Promise<{ omp: Omp; address: string }> {
	await omp.close();
	const relays = join(world.root, machine, "agent/omp-mesh/relays");
	for (const key of await readdir(relays)) {
		const file = join(relays, key, "relay.json");
		await Bun.write(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), maxRunsPerHour: runs }));
	}
	const again = await world.omp(machine, join(world.root, machine, "code", project));
	return { omp: again, address: await connected(again) };
}

/** Waits until `omp` lists the conversation `address`. */
const lists = (omp: Omp, address: string) => until(`${address} is listed`, async () => ((await command(omp, "/mesh")).includes(`    ${address}`) ? true : undefined));

/** Asks and waits, again and again, until the model is told `fact`: how long that round took and what its `wait` said. */
async function askUntilHeld(omp: Omp, to: string, fact: string) {
	const from = omp.requests.length;
	// The limits set in these tests are met by the second question.
	for (let n = 1; n <= 2; n++) {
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
	test("an idle agent wakes for a question and answers it itself, with nobody typing there", async () => {
		const { desktop, laptop, lap } = await pair(world, "idle");
		const asked = laptop.requests.length;
		const from = desktop.requests.length;
		await write(desktop, lap, "SIDEQ the staging port changed to 6123. Which test runner does the client use?");
		await until("the answer", () => (heard(desktop, from).includes("SIDE-ANSWER") ? true : undefined));
		const { withTools, without } = reading(laptop, asked, "6123");
		expect(withTools.length).toBeGreaterThan(0);
		expect(without).toHaveLength(0);
		expect(heard(laptop, asked)).toContain(header);
		await laptop.turn([], "and again\n").done();
		expect(peerMessages(laptop, "staging port changed")).toBe(1);
	}, 60_000);

	test("a question to me@ a conversation is answered, and the answer comes back", async () => {
		const { desktop, lap } = await pair(world, "own-name");
		const from = desktop.requests.length;
		await desktop.turn([["write", { path: `agent://${lap.replace(/^alice@/, "me@")}`, content: "SIDEQ to my own" }], ["wait", {}]]).done();
		await until("the answer", () => (heard(desktop, from).includes("SIDE-ANSWER") ? true : undefined));
	}, 60_000);

	test("me@ a project reaches one of two open conversations, the one its person typed in last; me@ a conversation reaches that one", async () => {
		const { desktop, laptop, lap } = await pair(world, "choice");
		const second = await world.omp("laptop", await world.checkout("laptop", "choice-again", "git@github.com:acme/choice.git"));
		const own = (address: string) => address.replace(/^alice@/, "me@");
		const [first, other] = [own(lap), own(await connected(second))];
		for (const [mark, chosen, passed, address] of [["FOR-SECOND", second, laptop, first], ["FOR-FIRST", laptop, second, other]] as const) {
			await chosen.turn([], "typed here\n").done();
			await Bun.sleep(1500);
			// The other one works later than that, but nobody types there: only its address leads to it.
			await desktop.tool("write", { path: `agent://${address}`, content: `JUST-NEWS NOT-${mark}` });
			await until("the message to that conversation", () => (heard(passed).includes(`NOT-${mark}`) ? true : undefined));
			await Bun.sleep(1500);
			expect(heard(chosen)).not.toContain(`NOT-${mark}`);
			const sent = await desktop.tool("write", { path: "agent://me@choice", content: `JUST-NEWS ${mark}` });
			expect(sent.text).toContain("Sent to");
			await until(mark, () => (heard(chosen).includes(`JUST-NEWS ${mark}`) ? true : undefined));
			await Bun.sleep(1500);
			expect(heard(passed)).not.toContain(`JUST-NEWS ${mark}`);
		}
		await second.close();
	}, 90_000);

	test("a closed conversation's own address takes mail from somebody who never wrote to it; one never seen is refused", async () => {
		const { desktop, laptop, lap } = await pair(world, "unlisted");
		await laptop.turn([], "something to resume\n").done();
		await laptop.close();
		await until("it is no longer listed", async () => ((await command(desktop, "/mesh")).split("\n").some(line => line.startsWith(`    ${lap}`)) ? undefined : true));
		// The list of who is there arrives again while the command runs, without this address.
		const slow = await desktop.tool("bash", { command: `sleep 4; echo "JUST-NEWS BY-SHELL" > agent://${lap}` });
		expect(slow.text).not.toContain("Unknown agent");
		for (const [address, mark] of [[lap, "BY-NAME"], [lap.replace(/^alice@/, "me@"), "BY-ME"]]) {
			const sent = await desktop.tool("write", { path: `agent://${address}`, content: `JUST-NEWS ${mark}` });
			expect(sent).toMatchObject({ isError: false, text: expect.stringContaining("Stored for") });
		}
		const never = await desktop.tool("write", { path: `agent://${lap.replace(/\d+$/, "99")}`, content: "JUST-NEWS to nobody" });
		expect(never).toMatchObject({ isError: true, text: expect.stringContaining("Write to alice@unlisted instead") });
		const resumed = await world.omp("laptop", join(world.root, "laptop/code/unlisted"), { args: ["--continue"] });
		await until("all of them", () => (["BY-SHELL", "BY-NAME", "BY-ME"].every(mark => heard(resumed).includes(mark)) ? true : undefined));
		await resumed.close();
	}, 90_000);

	test("mail for a closed conversation is written for a project it serves, not for the sender's first", async () => {
		const relay = await world.relay("overlap");
		const [both, one] = ["git@github.com:acme/shared.git", "git@github.com:acme/single.git"];
		await relay.admin("project", "add", "a-first", both);
		await relay.admin("project", "add", "b-second", both, one);
		await relay.admin("member", "add", "alice", "--project", "a-first", "--project", "b-second");
		const desktop = await world.omp("desktop", await world.checkout("desktop", "shared", both));
		await command(desktop, `/mesh connect ${await relay.invite("alice")}`);
		await connected(desktop);
		const dir = await world.checkout("laptop", "single", one);
		const laptop = await world.omp("laptop", dir);
		await command(laptop, `/mesh connect ${/ompm1:\S+/.exec(await command(desktop, "/mesh connect"))?.[0]}`);
		const lap = await connected(laptop);
		await until("it is listed", async () => ((await command(desktop, "/mesh")).includes(lap) ? true : undefined));
		await laptop.turn([], "something to resume\n").done();
		await laptop.close();
		await until("it is no longer listed", async () => ((await command(desktop, "/mesh")).split("\n").some(line => line.startsWith(`    ${lap}`)) ? undefined : true));
		expect((await desktop.tool("write", { path: `agent://${lap}`, content: "JUST-NEWS SECOND-PROJECT" })).text).toContain("Stored for");
		const resumed = await world.omp("laptop", dir, { args: ["--continue"] });
		await until("the message", () => (heard(resumed).includes("SECOND-PROJECT") ? true : undefined));
		await resumed.close();
	}, 90_000);

	test("a recent message for a closed laptop wakes the next conversation there, resumed or new", async () => {
		const { desktop, laptop, lap } = await pair(world, "reopened");
		const dir = await world.checkout("laptop", "reopened-again", "git@github.com:acme/reopened.git");
		await laptop.close();
		let open = await world.omp("laptop", dir);
		await connected(open);
		await open.turn([], "something to resume\n").done();
		const device = lap.slice(0, lap.lastIndexOf(".") + 1);
		for (const [how, args] of [["resumed", ["--continue"]], ["new", []]] as [string, string[]][]) {
			await open.close();
			await until("nobody is there", async () => ((await command(desktop, "/mesh")).split("\n").some(line => line.startsWith(`    ${device}`)) ? undefined : true));
			const file = join(world.root, `woken-${how}`);
			const sent = await desktop.tool("write", { path: "agent://alice@reopened", content: `please\nSCRIPT:${JSON.stringify([["bash", { command: `touch ${file}` }]])}` });
			expect(sent.text).toContain("Stored for alice");
			open = await world.omp("laptop", dir, { args });
			await until(`a ${how} conversation to do it`, async () => ((await world.exists("laptop", file)) ? true : undefined));
			expect(heard(open).includes("something to resume")).toBe(how === "resumed");
		}
		await open.close();
	}, 120_000);

	test("a new question starts the count of replies again, at an agent nobody types at too", async () => {
		const { relay, desktop, laptop, lap } = await pair(world, "counts");
		const ask = (mark: string): [string, object][] => [["write", { path: `agent://${lap}`, content: `SIDEQ ${mark}` }], ["wait", {}]];
		/** The count the newest message at the relay carries. */
		const newest = () => {
			const db = new Database(join(relay.dir, "relay.db"), { readonly: true });
			try {
				return db.query<{ hops: number }, []>("SELECT hops FROM envelopes ORDER BY rowid DESC LIMIT 1").get()?.hops;
			} finally {
				db.close();
			}
		};
		// Each goes on from the answer before it.
		await desktop.turn([...ask("one"), ...ask("two"), ...ask("three")]).done(50_000);
		expect(newest()).toBe(5);
		relay.ahead += 11 * 60_000;
		// The person types on the desktop, never on the laptop.
		await desktop.turn([], "go on\n").done();
		const from = desktop.requests.length;
		const answers = () => desktop.requests.at(-1)?.messages.filter(message => JSON.stringify(message.content).includes("SIDE-ANSWER")).length ?? 0;
		const before = answers();
		await desktop.turn(ask("a new one")).done(50_000);
		await until("its answer", () => (desktop.requests.length > from && answers() > before ? true : undefined));
		expect(heard(laptop)).toContain("a new one");
		expect(newest()).toBe(1);
	}, 120_000);

	test("two agents of one person answer each other far more than 30 times in a row, with nobody typing and nothing held", async () => {
		const { relay, desktop, laptop, lap } = await pair(world, "count");
		await write(desktop, lap, "COUNT:1:45");
		await until("the count to end", () => (heard(laptop).includes("COUNT:45:45") ? true : undefined), 90_000);
		expect(heard(desktop)).toContain("COUNT:44:45");
		const db = new Database(join(relay.dir, "relay.db"), { readonly: true });
		try {
			expect(db.query("SELECT count(*) AS sent, max(e.hops) AS hops, sum(d.held_at IS NOT NULL) AS held FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id").get()).toEqual({ sent: 45, hops: 44, held: 0 });
		} finally {
			db.close();
		}
	}, 120_000);

	test("over a limit the person set there a message waits, its sender is told, and it goes in by itself where there is room", async () => {
		const { relay, desktop, laptop: before } = await pair(world, "rate");
		const { omp: laptop, address } = await limited("laptop", before, "rate", 2);
		expect(await command(laptop, "/mesh")).toContain("at most 2 run(s) an hour");
		await lists(desktop, address);
		for (let n = 1; n <= 2; n++) await write(desktop, address, `JUST-NEWS number ${n}`);
		await until("the limit is reached", () => (heard(laptop).includes("number 2") ? true : undefined));
		await write(desktop, "alice@rate", "JUST-NEWS ONE-TOO-MANY");
		await until("it is held", async () => (/held \(rate/.test(await relay.admin("status")) ? true : undefined));
		await desktop.turn([], "and now?\n").done();
		expect(heard(desktop)).toContain("because of a limit alice set on that machine");
		expect(heard(laptop)).not.toContain("ONE-TOO-MANY");
		// Each conversation counts for itself: a new one there has room.
		await laptop.rpc("new_session");
		await until("a new address", async () => ((await connected(laptop)) === address ? undefined : true));
		expect(heard(laptop)).not.toContain("ONE-TOO-MANY");
		relay.ahead += 61_000;
		await until("it is read", () => (heard(laptop).includes("ONE-TOO-MANY") ? true : undefined));
		await laptop.turn([], "and now\n").done();
		expect(peerMessages(laptop, "ONE-TOO-MANY")).toBe(1);
	}, 90_000);

	test("the answer to a question that is no longer open wakes the agent there, with nobody typing", async () => {
		const { relay, desktop, laptop, desk } = await pair(world, "late");
		await write(desktop, "alice@late", "JUST-NEWS LATE-QUESTION");
		await until("it is read", () => (heard(laptop).includes("LATE-QUESTION") ? true : undefined));
		// The one that asked goes on in a new conversation, which knows of no question.
		await desktop.rpc("new_session");
		await until("a new address", async () => ((await connected(desktop)) === desk ? undefined : true));
		const from = desktop.requests.length;
		await laptop.turn([["write", { path: `agent://${desk}`, content: "JUST-NEWS LATE-ANSWER" }]]).done();
		await until("it is read", () => (heard(desktop, from).includes("LATE-ANSWER") ? true : undefined));
		expect(heard(desktop, from)).not.toContain("had read your message");
		expect(await relay.admin("status")).not.toContain("held");
	}, 60_000);

	test("what is written after a question that had waited is not said to answer it", async () => {
		const { relay, desktop, laptop: before, desk } = await pair(world, "late-question");
		const { omp: laptop, address } = await limited("laptop", before, "late-question", 1);
		await lists(desktop, address);
		await write(desktop, address, "JUST-NEWS the one there is room for");
		await until("the limit is reached", () => (heard(laptop).includes("there is room for") ? true : undefined));
		await write(desktop, "alice@late-question", "JUST-NEWS LATE-DELETE may I delete src/legacy.ts? I wait for your yes.");
		await until("it is held", async () => (/held \(rate/.test(await relay.admin("status")) ? true : undefined));
		// Each conversation counts for itself: another one there has room.
		const second = await world.omp("laptop", await world.checkout("laptop", "late-question-again", "git@github.com:acme/late-question.git"));
		await connected(second);
		// The one asked is at something of its own when the question comes in after all, and then writes about that.
		const turn = second.turn([
			["bash", { command: "sleep 8" }],
			["write", { path: `agent://${desk}`, content: "JUST-NEWS GO-AHEAD the search is finished, merge it" }],
		]);
		await turn.started("bash");
		const from = desktop.requests.length;
		relay.ahead += 61_000;
		await turn.done();
		expect(heard(second)).toContain("LATE-DELETE");
		await until("it is read", () => (heard(desktop, from).includes("GO-AHEAD") ? true : undefined));
		expect(heard(desktop, from)).not.toMatch(/had read your message|\(reply to /);
		await second.close();
	}, 90_000);

	test("with two questions read at once, neither of two replies is said to answer either", async () => {
		const { desktop, laptop, desk, lap } = await pair(world, "two-questions");
		const turn = laptop.turn([
			["bash", { command: "sleep 6" }],
			["write", { path: `agent://${desk}`, content: "JUST-NEWS REPLY-ONE yes, ISO dates" }],
			["write", { path: `agent://${desk}`, content: "JUST-NEWS REPLY-TWO no, never delete done items" }],
		]);
		await turn.started("bash");
		const from = desktop.requests.length;
		await write(desktop, lap, "JUST-NEWS should due dates be ISO 8601?");
		await write(desktop, lap, "JUST-NEWS may clear() delete completed items?");
		await turn.done();
		await until("both replies", () => (["REPLY-ONE", "REPLY-TWO"].every(mark => heard(desktop, from).includes(mark)) ? true : undefined));
		expect(heard(desktop, from)).not.toMatch(/had read your message|\(reply to /);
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
		expect(reading(laptop, from, "BUSY-MARK").without).toHaveLength(0);
		expect(peerMessages(laptop, "BUSY-MARK")).toBe(1);
	}, 60_000);

	test("a message that arrives as a run ends wakes the agent again, once", async () => {
		const { desktop, laptop, lap } = await pair(world, "ending");
		const from = laptop.requests.length;
		const turn = laptop.turn([], "STALL:4000\n");
		await until("the last reply is streaming", () => (laptop.requests.length > from ? true : undefined));
		const asked = desktop.requests.length;
		await write(desktop, lap, "SIDEQ RACE-MARK still there?");
		await turn.done();
		await until("the answer", () => (heard(desktop, asked).includes("SIDE-ANSWER") ? true : undefined));
		await laptop.turn([], "anything new?\n").done();
		expect(peerMessages(laptop, "RACE-MARK")).toBe(1);
	}, 60_000);

	test("a message omp still holds when the person presses Esc is read after it, once", async () => {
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
		await until("the message to be read", () => (heard(laptop, from).includes("ESC-MARK") ? true : undefined));
		await laptop.turn([], "anything new?\n").done();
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
		// One question, read and replied to at once: the one asked had read it, and that much is said.
		expect(heard(desktop, from)).toContain("had read your message to `alice@waiting`");
		for (const outcome of turn.outcomes()) expect(outcome.text).not.toContain("without replying");
	}, 60_000);

	test("over a limit set there the question is held, and the asker's wait ends at once saying why", async () => {
		const { desktop, laptop } = await pair(world, "limits");
		const { address } = await limited("laptop", laptop, "limits", 1);
		await lists(desktop, address);
		const held = await askUntilHeld(desktop, "alice@limits", "waits, because of a limit alice set on that machine");
		expect(held.ms).toBeLessThan(10_000);
		expect(held.wait).not.toContain("without replying");
	}, 90_000);

	test("an answer over a limit set here is held, and the wait that is open for it ends at once saying why", async () => {
		const { desktop: before, lap } = await pair(world, "answers");
		const { omp: desktop } = await limited("desktop", before, "answers", 1);
		await lists(desktop, lap);
		const held = await askUntilHeld(desktop, "alice@answers", "has arrived but waits, because of a limit your person set on this machine");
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
