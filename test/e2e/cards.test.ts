/** What the person and omp's `wait` see of a message between two machines: the cards, their words, and when a wait ends. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type Omp, until } from "../harness/omp";
import { pair, World } from "./world";

let world: World;

beforeAll(async () => {
	world = await World.create();
});
afterEach(() => world.clear());
afterAll(() => world?.close());

/** One run that writes to `to` and waits `waits` times: what the card of the write and each result say. */
async function ask(omp: Omp, to: string, content: string, waits = 0) {
	const turn = omp.turn([["write", { path: `agent://${to}`, content }], ...Array.from({ length: waits }, (): [string, object] => ["wait", {}])]);
	await turn.done(60_000);
	const [write, ...waited] = turn.outcomes();
	const { receipts } = write.details as { receipts: { outcome: string }[] };
	return { outcome: receipts[0].outcome, waited: waited.map(one => one.text) };
}

describe("cards", () => {
	test("the incoming card shows the message first and nothing is said beside it; the outgoing card says what became of it", async () => {
		const { desktop, laptop, desk, lap } = await pair(world, "cards");
		const mark = laptop.frames.length;
		expect((await ask(desktop, lap, "CARD-QUESTION: which port?")).outcome).toBe("sent");

		const card = await laptop.frame("the card", mark, frame => frame.type === "irc_message");
		const { details } = card.message as { details: { message: string } };
		expect(details.message.split("\n")[0]).toBe("> CARD-QUESTION: which port?");
		expect(details.message).toContain("[omp-mesh]");
		await until("the laptop's agent has read it", () => (laptop.findMessage("CARD-QUESTION") ? true : undefined));
		// The card is omp's; a line of ours for each message would only fill the feed.
		expect(laptop.frames.slice(mark).filter(frame => frame.type === "extension_ui_request" && frame.method === "notify" && String(frame.message).includes(desk))).toEqual([]);

		await laptop.close();
		await until("the laptop is gone", async () => ((await ask(desktop, "me@cards", "ARE-YOU-THERE")).outcome === "stored" ? true : undefined), 30_000);
	}, 120_000);

	test("wait ends when the teammate's run ended without an answer, and says so", async () => {
		const { desktop, lap } = await pair(world, "silent");
		const began = Date.now();
		const { waited } = await ask(desktop, lap, "QSILENT: which test runner?", 2);
		expect(waited.join("\n")).toContain(`\`${lap}\` finished its turn without replying`);
		// Not after omp's windows of five seconds and then four minutes.
		expect(Date.now() - began).toBeLessThan(30_000);
	}, 90_000);

	test("wait never says that a teammate finished while it is still working", async () => {
		const { desktop, lap } = await pair(world, "working");
		// The laptop's model takes eight seconds and then answers: longer than omp's first window.
		const { waited } = await ask(desktop, lap, "STALL:8000 how long?", 2);
		expect(waited.join("\n")).not.toContain("finished its turn");
		await until("the answer", () => (JSON.stringify(desktop.requests.at(-1)?.messages).includes("MAIN-END") ? true : undefined), 20_000);
	}, 90_000);
});
