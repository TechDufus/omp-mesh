/** What a person does about messages that wait: from the overview to the filtered list, then releasing and dropping. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_HOPS } from "../../protocol/src";
import { Mesh, type Peer } from "../../relay/test/harness";
import { Browser, chrome } from "./browser";

describe.skipIf(!chrome)("messages that wait", () => {
	let mesh: Mesh;
	let browser: Browser;
	/** Bob's, whom the limits are for: writes to alice's conversation on her desk. */
	let first: Peer;
	/** Alice's own, on another machine of hers. */
	let second: Peer;
	let desk: Peer;
	/** Past the replies in a row. */
	let replies: string;
	/** Left for its person by the recipient. */
	let other: string;

	/** Sends from `from` to the conversation `to`, which leaves it waiting. */
	const leaveWaiting = async (from: Peer, to: Peer, hops: number): Promise<string> => {
		mesh.advance(1000);
		const { id } = await from.say({ to: to.address, project: "web-app", hops });
		const offer = await to.next("offer", frame => frame.delivery === id);
		if (hops > MAX_HOPS) to.write({ t: "take", delivery: id, attempt: offer.attempt, run: true });
		else await to.ack(id, offer.attempt, "held", "waiting");
		await to.sync();
		return id;
	};

	beforeAll(async () => {
		mesh = await Mesh.team();
		first = await mesh.open(await mesh.device("bob"));
		second = await mesh.open(await mesh.device("alice"));
		desk = await mesh.open(await mesh.device("alice", "desk"));
		other = await leaveWaiting(second, desk, 0);
		replies = await leaveWaiting(first, desk, MAX_HOPS + 1);
		// Somebody else's, between their own machines: alice sees it and may do nothing about it.
		const theirs = await mesh.open(await mesh.device("bob", "desk"));
		await leaveWaiting(first, theirs, 0);
		browser = await Browser.open();
		await browser.signIn((await mesh.admin({ cmd: "console", name: "alice" })).message ?? "");
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
	});

	test("the overview opens the held ones, which say what each waits for", async () => {
		await browser.click("See deliveries");
		await browser.see(`Too many replies in a row: waits for a prompt in ${desk.address}, or a release`);
		await browser.see(`Waits for a prompt in ${desk.address}, or a release`);
		expect(await browser.view.evaluate<string>(`document.querySelector('[aria-label="Filter deliveries"] select').value`)).toBe("held");
		// Three wait; alice may release and drop the two that are hers.
		expect(await browser.view.evaluate<string[]>(`[...document.querySelectorAll("table button")].map(button => button.textContent.split(" ")[0])`)).toEqual(["Release", "Drop", "Release", "Drop"]);
	}, 20_000);

	test("releasing offers it again, and dropping tells the sender", async () => {
		const row = `[...document.querySelectorAll("button")].some(button => button.textContent === ${JSON.stringify(`Release the message from ${first.address}`)})`;
		await browser.click(`Release the message from ${first.address}`);
		// The list is read again and moves up: the dialog stays in front of it until then.
		await browser.openWithout("/api/v1/deliveries", () => browser.click("Release message"));
		expect(await browser.view.evaluate<unknown>(`[document.querySelectorAll("dialog[open]").length, ${row}]`)).toEqual([1, true]);
		await browser.view.evaluate("window.answer()");
		await browser.closed();
		expect(await browser.view.evaluate<boolean>(row)).toBe(false);
		await browser.see("Released the message.");
		expect(await desk.next("offer", frame => frame.delivery === replies)).toMatchObject({ released: true });

		await browser.click(`Drop the message from ${second.address}`);
		// It does not wait for ever for a list that does not come.
		await browser.openWithout("/api/v1/deliveries", () => browser.click("Drop message"));
		await browser.closed();
		await browser.see("Dropped the message.");
		await browser.view.evaluate("window.answer()");
		expect(await second.next("receipt", frame => frame.id === other && frame.state === "refused")).toMatchObject({ state: "refused" });
		await browser.go("#/deliveries?state=refused");
		await browser.until(`[...document.querySelectorAll("table tbody tr")].some(row => row.textContent.includes("Dropped"))`, "the message as dropped, not as refused");
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("My mesh reaches every message of one's own that is under way, not only the newest page", async () => {
		// The one released above is still under way, and older than a full page of these.
		for (let i = 0; i < 100; i++) await second.say({ to: desk.address, project: "web-app" });
		const rows = `document.querySelectorAll('table[aria-label="My messages under way"] tbody tr').length`;
		await browser.go("#/me");
		await browser.until(`${rows} === 100`, "a full page of messages");
		await browser.click("Show older messages");
		await browser.until(`${rows} === 101`, "the oldest message too");
		expect(browser.errors).toEqual([]);
	}, 30_000);
});
