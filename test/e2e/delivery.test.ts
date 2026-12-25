/** When a message reaches the agent it was for, and what its sender is told. Each test has a relay and machines of its own. */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { until } from "../harness/omp";
import { command, connected, header, heard, limited, lists, pair, peerMessages, reading, write, World } from "./world";

let world: World;

beforeAll(async () => {
	world = await World.create();
});
afterEach(() => world.clear());
afterAll(() => world?.close());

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

		// A wait that runs out says what each side has seen, or a failure that comes once explains nothing.
		const report = await until("what never comes", () => undefined, 1).catch((error: Error) => error.message);
		expect(report).toStartWith("timed out waiting for what never comes\nWhat the relay has:\n");
		expect(report).toMatch(/  message  recorded, attempt 1: SIDEQ the staging port changed/);
		expect(report).toMatch(/ s ago  laptop \(\d+\): its model is asked: .*SIDEQ the staging port changed/);
		expect(report).toMatch(/ s ago  desktop \(\d+\): a message enters: .*SIDE-ANSWER/);
		expect(report).toMatch(/ s ago  relay: \S+ connected/);
	});

	test("a question to me@ a conversation is answered, and the answer comes back", async () => {
		const { desktop, lap } = await pair(world, "own-name");
		const from = desktop.requests.length;
		await desktop.turn([["write", { path: `agent://${lap.replace(/^alice@/, "me@")}`, content: "SIDEQ to my own" }], ["wait", {}]]).done();
		await until("the answer", () => (heard(desktop, from).includes("SIDE-ANSWER") ? true : undefined));
	});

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
	});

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
	});

	test("a progress note a later message has overtaken is not shown after a restart, one that came after it is, and its sender is told once that each waits", async () => {
		const { relay, desktop, laptop, lap } = await pair(world, "overtaken");
		const waiting = (count: number) => until(`${count} to wait`, async () => ((await relay.admin("status")).split(`→ ${lap}  held`).length === count + 1 ? true : undefined));
		await write(desktop, `${lap}?progress`, "JUST-NEWS FIRST-NOTE");
		await waiting(1);
		await write(desktop, lap, "JUST-NEWS ITS-ANSWER");
		await until("the answer", () => (heard(laptop).includes("ITS-ANSWER") ? true : undefined));
		await write(desktop, `${lap}?progress`, "JUST-NEWS SECOND-NOTE");
		await waiting(2);
		/** How often the sender's model has read that a message waits. */
		const told = async () => {
			await desktop.turn([], "go on\n").done();
			return JSON.stringify(desktop.requests.at(-1)?.messages).split("waits until alice types there").length - 1;
		};
		expect(await told()).toBe(2);
		await relay.stop();
		await until("the desktop to notice", async () => ((await command(desktop, "/mesh")).includes("connected as") ? undefined : true));
		await relay.start();
		await connected(desktop);
		expect(await told()).toBe(2);

		await laptop.close();
		const resumed = await world.omp("laptop", join(world.root, "laptop/code/overtaken"), { args: ["--continue"] });
		expect(await connected(resumed)).toBe(lap);
		await resumed.turn([], "good morning\n").done();
		expect(heard(resumed)).toContain("ITS-ANSWER");
		expect(heard(resumed)).toContain("SECOND-NOTE");
		expect(heard(resumed)).not.toContain("FIRST-NOTE");
		await waiting(0);
		await resumed.close();
	});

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
	});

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
	});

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
	});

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
	});

	test("over a limit the person set there a message waits, its sender is told, and it goes in by itself where there is room", async () => {
		const { relay, desktop, laptop: before } = await pair(world, "rate");
		const { omp: laptop, address } = await limited(world, "laptop", before, "rate", 2);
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
	});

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
	});

	test("what is written after a question that had waited is not said to answer it", async () => {
		const { relay, desktop, laptop: before, desk } = await pair(world, "late-question");
		const { omp: laptop, address } = await limited(world, "laptop", before, "late-question", 1);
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
	});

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
	});
});
