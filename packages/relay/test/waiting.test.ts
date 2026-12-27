/** What waits at the relay: which rule holds it, for whom, and what its person may do about it. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApiError, createClient } from "@omp-mesh/api";
import { DAY, HOUR, MAX_HOPS, MAX_OPEN_BYTES, MAX_WAITING_ITEMS, MINUTE, newSecret, OFFER_MS, PEER_MAIL_PREFIX, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, sha256 } from "@omp-mesh/protocol";
import { restoreBackup } from "../src/store/backup";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
let laptop: Device;
let desk: Device;
/** Writes to the person's other conversations; `bob` is the one that reads. */
let sender: Peer;
let bob: Peer;
/** Somebody else, whom the limits are for. */
let alice: Peer;

beforeEach(async () => {
	mesh = await Mesh.team();
	laptop = await mesh.device("bob");
	desk = await mesh.device("bob", "desk");
	sender = await mesh.open(laptop);
	bob = await mesh.open(desk);
	alice = await mesh.open(await mesh.device("alice"));
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };

/** Takes the offer of `id` for a run: granted, or the relay holds it. */
async function take(peer: Peer, id: string): Promise<"grant" | "gone"> {
	const offer = await peer.next("offer", f => f.delivery === id);
	peer.write({ t: "take", delivery: id, attempt: offer.attempt, run: true });
	await peer.sync();
	const [answer] = peer.frames.splice(peer.frames.findIndex(f => (f.t === "grant" || f.t === "gone") && f.delivery === id), 1);
	return answer.t === "grant" ? "grant" : "gone";
}

/** To the conversation that reads, by its own address. */
const toDesk = () => ({ to: bob.address, project: "web-app" });

/** Uses up the runs alice may cause for bob in ten minutes. */
async function spendRuns(): Promise<void> {
	for (let i = 0; i < RUNS_PER_SENDER; i++) expect(await take(bob, (await alice.say(toDesk())).id)).toBe("grant");
}

/** Gives the offer of `id` back, as a machine does whose person set a limit. */
async function overItsLimit(id: string): Promise<void> {
	await bob.ack(id, (await bob.next("offer", f => f.delivery === id)).attempt, "held", "limit");
}

/** A signed-in browser of this person. */
function browser(name: string) {
	const token = newSecret();
	const db = new Database(join(mesh.dir, "relay.db"));
	db.query("INSERT INTO sessions(hash, member_id, created_at, seen_at) SELECT ?, id, ?, ? FROM members WHERE name = ?").run(sha256(token), mesh.time, mesh.time, name);
	db.close();
	const base = mesh.relay.url.replace(/^ws/, "http");
	return createClient({ base, headers: { cookie: `${mesh.sessionCookie}=${token}`, origin: base } });
}

const refusal = (promise: Promise<unknown>) =>
	promise.then(
		() => "allowed",
		error => (error instanceof ApiError ? error.code : String(error)),
	);

describe("which rule holds it", () => {
	test("sender, recipient, API, status and log tell a rate, the replies in a row and anything else apart", async () => {
		const rated = (await sender.say({ ...toBob, body: "PRIVATE one" })).id;
		await overItsLimit(rated);
		expect(await sender.next("receipt", r => r.id === rated)).toMatchObject({ state: "held", reason: "limit", why: "rate" });
		mesh.advance(1000);
		const replied = (await alice.say({ ...toDesk(), hops: MAX_HOPS + 1, body: "PRIVATE two" })).id;
		expect(await take(bob, replied)).toBe("gone");
		expect(await alice.next("receipt", r => r.id === replied)).toMatchObject({ state: "held", why: "replies" });
		mesh.advance(1000);
		const other = (await sender.say({ ...toBob, body: "PRIVATE three" })).id;
		await bob.ack(other, (await bob.next("offer", f => f.delivery === other)).attempt, "held", "waiting");
		expect(await sender.next("receipt", r => r.id === other)).toMatchObject({ state: "held", why: "other" });

		// The ages are those of the moment the last one started to wait; time alone sends nothing.
		mesh.advance(3000);
		expect((await bob.drain("waiting")).at(-1)).toEqual({
			t: "waiting",
			count: 3,
			items: [
				{ delivery: rated, from: sender.address, age_s: 2, why: "rate" as const },
				{ delivery: replied, from: alice.address, age_s: 1, why: "replies" as const },
				{ delivery: other, from: sender.address, age_s: 0, why: "other" as const },
			],
		});

		const { items } = await browser("bob")("me.deliveries", { state: "held" });
		expect(items.map(each => [each.id, each.waiting?.rule, each.waiting?.for, each.waiting?.since])).toEqual([
			[other, "other", "bob", mesh.time - 3000],
			[replied, "replies", bob.address, mesh.time - 4000],
			[rated, "rate", "bob", mesh.time - 5000],
		]);

		const open = (await mesh.admin({ cmd: "status" })).status?.open ?? [];
		expect(open.filter(each => each.state === "held").map(each => [each.id, each.waiting])).toEqual([
			[rated, { rule: "rate", for_s: 5, for: "bob" }],
			[replied, { rule: "replies", for_s: 4, for: bob.address }],
			[other, { rule: "other", for_s: 3, for: "bob" }],
		]);

		for (const [id, why] of [[rated, "rate"], [replied, "replies"], [other, "other"]]) {
			expect(mesh.logged.filter(line => line.includes(id))).toEqual([expect.stringContaining(`waits (${why})`)]);
		}
		expect(mesh.logged.join("\n")).not.toContain("PRIVATE");
	});

	test("a wait that starts over after a further try is not logged or told again, and keeps its beginning", async () => {
		const id = (await sender.say(toBob)).id;
		await overItsLimit(id);
		expect(await sender.receipts(id)).toEqual(["held"]);
		const since = mesh.time;
		mesh.advance(MINUTE);
		await overItsLimit(id);
		expect(await sender.receipts(id)).toEqual([]);
		expect(mesh.logged.filter(line => line.includes(id))).toHaveLength(1);
		expect((await browser("bob")("me.deliveries", { state: "held" })).items[0].waiting?.since).toBe(since);
	});

	test("a message for one conversation is named as such, until that ends and leaves it to its person", async () => {
		const id = (await sender.say({ to: bob.address, project: "web-app" })).id;
		await bob.ack(id, (await bob.next("offer")).attempt, "held", "waiting");
		const waits = async () => (await mesh.admin({ cmd: "status" })).status?.open.find(each => each.id === id)?.waiting?.for;
		expect(await waits()).toBe(bob.address);
		bob.write({ t: "retire" });
		await bob.closed;
		expect(await waits()).toBe("bob");
	});

	test("each person connected is told of what waits for them, and one who comes later is told then", async () => {
		for (const [from, to, at] of [[sender, "bob@web-app", bob], [bob, "alice@web-app", alice]] as const) {
			const id = (await from.say({ to, project: "web-app" })).id;
			await at.ack(id, (await at.next("offer", f => f.delivery === id)).attempt, "held", "waiting");
		}
		expect((await alice.drain("waiting")).at(-1)).toMatchObject({ count: 1, items: [{ from: bob.address }] });
		expect((await bob.drain("waiting")).at(-1)).toMatchObject({ count: 1, items: [{ from: sender.address }] });
		await bob.close();
		const back = await mesh.reopen(bob);
		expect((await back.drain("waiting")).at(-1)).toMatchObject({ count: 1, items: [{ from: sender.address }] });
	});

	test("waiting names the oldest and counts all", async () => {
		const ids: string[] = [];
		for (let i = 0; i <= MAX_WAITING_ITEMS; i++) {
			const id = (await sender.say(toBob)).id;
			await bob.ack(id, (await bob.next("offer", f => f.delivery === id)).attempt, "held", "waiting");
			ids.push(id);
			mesh.time += 1;
		}
		const last = (await bob.drain("waiting")).at(-1);
		expect(last?.count).toBe(MAX_WAITING_ITEMS + 1);
		expect(last?.items?.map(item => item.delivery)).toEqual(ids.slice(0, MAX_WAITING_ITEMS));
	});
});

describe("a question for anyone", () => {
	let asker: Peer;
	const question = { to: "anyone@web-app", project: "web-app" };
	const view = async (person: string) => (await browser(person)("me.deliveries", {})).items[0];
	beforeEach(async () => {
		// Not on web-app, so who is there is not hers to know. Bob has one conversation to be asked in.
		asker = await mesh.open(await mesh.device("carol"));
		alice.write({ t: "bye" });
		await alice.closed;
		sender.write({ t: "bye" });
		await sender.closed;
	});

	test("does not tell its sender who was picked, until that person answers", async () => {
		const held = (await asker.say(question)).id;
		await bob.ack(held, (await bob.next("offer")).attempt, "held", "waiting");
		expect(await view("carol")).toMatchObject({ state: "held", waiting: { for: "anyone@web-app" } });
		expect((await view("carol")).recipient).toBeUndefined();
		expect(await view("bob")).toMatchObject({ recipient: { name: "bob" }, waiting: { for: "bob" } });
		await browser("carol")("me.cancelDelivery", { delivery: held });
		expect((await view("carol")).recipient).toBeUndefined();

		mesh.time += 1;
		const refused = (await asker.say(question)).id;
		await bob.ack(refused, (await bob.next("offer")).attempt, "refused", "own_devices_only");
		expect(await view("carol")).toMatchObject({ id: refused, state: "refused" });
		expect((await view("carol")).recipient).toBeUndefined();
		const all = JSON.parse((await mesh.admin({ cmd: "api", operation: "deliveries.list", input: {} })).message ?? "");
		expect(all.items[0]).toMatchObject({ id: refused, recipient: { name: "bob" } });

		mesh.time += 1;
		const answered = (await asker.say(question)).id;
		const grant = await bob.accept(answered);
		await bob.say({ to: asker.address, project: grant.envelope.sender.project, reply_to: answered });
		expect((await browser("carol")("me.deliveries", {})).items.find(each => each.id === answered)?.recipient?.name).toBe("bob");
	});
});

test("what one person released is not released for whoever a question for anyone goes to next", async () => {
	const alice = await mesh.open(await mesh.device("alice"));
	sender.write({ t: "bye" });
	await sender.closed;
	const id = (await alice.say({ to: "anyone@api", project: "api" })).id;
	await bob.ack(id, (await bob.next("offer")).attempt, "held", "waiting");
	await browser("bob")("me.releaseDelivery", { delivery: id });
	expect((await bob.next("offer")).released).toBe(true);
	const carol = await mesh.open(await mesh.device("carol"));
	mesh.advance(OFFER_MS);
	expect((await carol.next("offer")).released).toBeUndefined();
});

describe("what was dropped", () => {
	test.each(["desk", "laptop, then desk"])("does not come back when the machine is removed: %s", async removed => {
		const tower = await mesh.device("bob", "tower");
		const id = (await sender.say(toBob)).id;
		await bob.next("offer");
		// Dropped by its person, or withdrawn with the machine that wrote it.
		if (removed === "desk") await browser("bob")("me.cancelDelivery", { delivery: id });
		else await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" });
		const next = await mesh.open(tower);
		expect((await next.drain("landed")).flatMap(frame => frame.items)).toEqual([]);
		await mesh.admin({ cmd: "revoke", member: "bob", device: "desk" });
		expect(await next.drain("offer")).toEqual([]);
	});
});

describe("release", () => {
	test("lets a message in past the replies in a row, audited", async () => {
		const id = (await alice.say({ ...toDesk(), hops: MAX_HOPS + 1 })).id;
		expect(await take(bob, id)).toBe("gone");
		const mine = browser("bob");
		await mine("me.releaseDelivery", { delivery: id });
		const offer = await bob.next("offer", f => f.delivery === id);
		expect(offer.released).toBe(true);
		bob.write({ t: "take", delivery: id, attempt: offer.attempt, run: true });
		expect(await bob.next("grant", f => f.delivery === id)).toMatchObject({ may_run: true });
		expect((await bob.drain("waiting")).at(-1)?.count).toBe(0);
		expect(await refusal(mine("me.releaseDelivery", { delivery: id }))).toBe("conflict");
		const audit = JSON.parse((await mesh.admin({ cmd: "api", operation: "audit.list", input: { action: "me.releaseDelivery" } })).message ?? "");
		expect(audit.items).toEqual([expect.objectContaining({ actor: "bob", target: id, result: "ok" })]);
	});

	test("of somebody else's message stays within the rates: with no room it waits for the person", async () => {
		await spendRuns();
		const id = (await alice.say({ ...toDesk(), hops: MAX_HOPS + 1 })).id;
		expect(await take(bob, id)).toBe("gone");
		await browser("bob")("me.releaseDelivery", { delivery: id });
		expect(await take(bob, id)).toBe("gone");
		expect((await bob.drain("waiting")).at(-1)?.items).toEqual([expect.objectContaining({ delivery: id, why: "other" })]);
	});

	test("release and cancel are for a person's own messages, and release for whom it is to", async () => {
		const id = (await alice.say({ to: bob.address, project: "web-app" })).id;
		await bob.ack(id, (await bob.next("offer", f => f.delivery === id)).attempt, "held", "waiting");
		expect(await refusal(browser("carol")("me.releaseDelivery", { delivery: id }))).toBe("not_found");
		expect(await refusal(browser("carol")("me.cancelDelivery", { delivery: id }))).toBe("not_found");
		expect(await refusal(browser("alice")("me.releaseDelivery", { delivery: id }))).toBe("forbidden");
		await expect(mesh.admin({ cmd: "api", operation: "me.cancelDelivery", input: { delivery: id } })).rejects.toThrow("signed in");
		expect((await browser("carol")("me.deliveries", {})).items).toEqual([]);
		expect(await alice.stateOf(id)).toBe("held");

		await alice.receipts(id);
		await browser("alice")("me.cancelDelivery", { delivery: id });
		expect(await alice.receipts(id)).toEqual(["refused"]);
		expect((await browser("bob")("me.deliveries", { state: "failed" })).items.map(each => each.id)).toEqual([id]);
		expect((await bob.drain("waiting")).at(-1)).toMatchObject({ count: 0, items: [] });
		bob.write({ t: "take_held", max_bytes: 65_536 });
		expect(await bob.drain("grant")).toEqual([]);
		expect(await refusal(browser("bob")("me.cancelDelivery", { delivery: id }))).toBe("conflict");
	});

	test("cancel takes back an offer not yet taken", async () => {
		const id = (await sender.say(toBob)).id;
		await bob.next("offer");
		await browser("bob")("me.cancelDelivery", { delivery: id });
		expect((await bob.next("gone")).delivery).toBe(id);
		expect(await sender.stateOf(id)).toBe("refused");
	});
});

test("sealed direct mail cannot borrow a grant from another shared project", async () => {
	const body = `${PEER_MAIL_PREFIX}opaque.ciphertext`;
	expect(await alice.say({ to: bob.address, project: "api", body })).toMatchObject({ error: "not_found" });
	expect(await bob.say({ to: alice.address, project: "api", body })).toMatchObject({ error: "not_found" });
	expect(await alice.say({ to: "anyone@web-app", project: "web-app", body })).toMatchObject({ error: "not_found" });
	expect((await alice.say({ ...toBob, body })).error).toBeUndefined();
});

test.each(["alice", "bob"])("legacy sealed mail cannot outlive the last project grant of %s", async name => {
	const project = toBob.project;
	await mesh.admin({ cmd: "team-add", name: "platform", members: [name], projects: [project] });
	const draft = { ...toDesk(), body: `${PEER_MAIL_PREFIX}opaque.ciphertext` };
	const granted = await alice.say(draft);
	const { attempt } = await bob.accept(granted.id);
	const held = await alice.say(draft);
	await overItsLimit(held.id);
	const pending = await alice.say(draft);
	await bob.ack(pending.id, (await bob.next("offer", f => f.delivery === pending.id)).attempt, "released");
	const offered = await alice.say(draft);
	await bob.next("offer", f => f.delivery === offered.id);

	await mesh.admin({ cmd: "member-remove", name, projects: [project] });
	expect(await alice.stateOf(granted.id)).toBe("granted");
	expect(await alice.stateOf(held.id)).toBe("held");
	expect(await alice.stateOf(pending.id)).toBe("pending");
	expect(await alice.stateOf(offered.id)).toBe("offered");
	await mesh.admin({ cmd: "team-remove", name: "platform", members: [name], projects: [] });
	expect((await bob.drain("gone")).map(f => f.delivery).sort()).toEqual([granted.id, offered.id].sort());
	expect(await alice.next("receipt", f => f.id === granted.id)).toMatchObject({ state: "unconfirmed", reason: "not_member" });
	for (const { id } of [pending, offered, held]) {
		expect(await alice.next("receipt", f => f.id === id)).toMatchObject({ state: "refused", reason: "not_member" });
	}

	await mesh.admin({ cmd: "member-add", name, projects: [project] });
	await bob.ack(granted.id, attempt, "recorded");
	expect(await alice.stateOf(granted.id)).toBe("unconfirmed");
	expect(await refusal(browser("bob")("me.releaseDelivery", { delivery: held.id }))).toBe("conflict");
	mesh.advance(MINUTE);
	expect(await bob.drain("offer")).toEqual([]);
	expect((await bob.accept((await alice.say(draft)).id)).envelope.body).toBe(draft.body);
});

test("removing a machine cannot recycle its granted or recorded legacy sealed messages", async () => {
	const draft = { ...toBob, body: `${PEER_MAIL_PREFIX}opaque.ciphertext` };
	sender.write({ t: "bye" });
	await sender.closed;
	const read = await alice.say(draft);
	await bob.ack(read.id, (await bob.accept(read.id)).attempt, "recorded");
	const granted = await alice.say(draft);
	await bob.accept(granted.id);
	const other = await mesh.open(laptop);
	await mesh.admin({ cmd: "revoke", member: "bob", device: desk.name });
	expect(await alice.stateOf(read.id)).toBe("recorded");
	expect(await alice.stateOf(granted.id)).toBe("unconfirmed");
	expect(await other.drain("offer")).toEqual([]);
});

test("a seal prefix in a person's own text does not change prompt delivery", async () => {
	const body = `${PEER_MAIL_PREFIX}ordinary text`;
	const { id } = await sender.say({ ...toDesk(), body });
	await bob.ack(id, (await bob.accept(id)).attempt, "held", "waiting");
	expect(await sender.stateOf(id)).toBe("held");
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect((await bob.next("grant", f => f.delivery === id)).envelope.body).toBe(body);
});

test("sealed peer mail held at the relay retries after quota opens, not when the recipient types", async () => {
	for (let i = 0; i < RUNS_PER_SENDER; i++) {
		const id = (await alice.say(toDesk())).id;
		await bob.ack(id, (await bob.accept(id, true)).attempt, "recorded");
	}
	mesh.advance(MINUTE);
	const id = (await alice.say({ ...toDesk(), body: `${PEER_MAIL_PREFIX}opaque.ciphertext` })).id;
	expect(await take(bob, id)).toBe("gone");
	expect(await alice.next("receipt", f => f.id === id)).toMatchObject({ state: "held", reason: "limit", why: "rate" });
	expect((await bob.drain("waiting")).at(-1)?.items).toEqual([expect.objectContaining({ delivery: id, why: "rate" })]);
	expect((await browser("bob")("me.deliveries", { state: "held" })).items[0]).toMatchObject({ id, waiting: { rule: "rate" } });
	expect((await mesh.admin({ cmd: "status" })).status?.open.find(row => row.id === id)?.waiting?.rule).toBe("rate");
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect(await bob.drain("grant")).toEqual([]);
	mesh.advance(RUNS_PER_SENDER_WINDOW_MS - MINUTE + 1);
	expect(await take(bob, id)).toBe("grant");
});

describe("what a waiting message costs its sender", () => {
	/** As if it were as large as everything one person may have under way. */
	function fill(id: string): void {
		const db = new Database(join(mesh.dir, "relay.db"));
		db.query("UPDATE deliveries SET bytes = ? WHERE envelope_id = ?").run(MAX_OPEN_BYTES, id);
		db.close();
	}

	test("its place is free again once a limit lets it in, or somebody cancels it", async () => {
		const rated = (await sender.say(toBob)).id;
		await overItsLimit(rated);
		fill(rated);
		expect(await sender.say(toBob)).toMatchObject({ error: "too_many_open" });
		mesh.advance(MINUTE);
		const offer = await bob.next("offer", f => f.delivery === rated);
		bob.write({ t: "take", delivery: rated, attempt: offer.attempt, run: true });
		await bob.ack(rated, (await bob.next("grant", f => f.delivery === rated)).attempt, "recorded");
		expect((await sender.say(toBob)).error).toBeUndefined();

		const waiting = (await sender.say(toBob)).id;
		await bob.ack(waiting, (await bob.next("offer", f => f.delivery === waiting)).attempt, "held", "waiting");
		fill(waiting);
		expect(await sender.say(toBob)).toMatchObject({ error: "too_many_open" });
		await browser("bob")("me.cancelDelivery", { delivery: waiting });
		expect((await sender.say(toBob)).error).toBeUndefined();
	});
});

test("what a removed machine leaves behind starts no more runs than the rates allow", async () => {
	const tower = await mesh.device("bob", "tower");
	// Of all of bob's, only the conversation on the tower is left to go to.
	sender.write({ t: "bye" });
	await sender.closed;
	const ids: string[] = [];
	for (let i = 0; i < RUNS_PER_SENDER + 2; i++) {
		const id = (await alice.say(toDesk())).id;
		// Read without a run, as far as the machine says.
		await bob.ack(id, (await bob.accept(id, false)).attempt, "recorded");
		ids.push(id);
	}
	const next = await mesh.open(tower);
	await mesh.admin({ cmd: "revoke", member: "bob", device: "desk" });
	const runs: string[] = [];
	for (const id of ids) runs.push(await take(next, id));
	expect(runs.filter(answer => answer === "grant")).toHaveLength(RUNS_PER_SENDER);
	expect((await next.drain("waiting")).at(-1)?.items?.map(item => item.why)).toEqual(["other", "other"]);
});

test("a body with half a surrogate pair is a bad frame, not a forged message", async () => {
	const envelope = sender.envelope({ ...toBob, body: "buy milk \ud83e" });
	sender.write({ t: "send", envelope });
	expect(await sender.next("error")).toMatchObject({ id: envelope.id, code: "bad_frame" });
	expect(await bob.drain("offer")).toEqual([]);
});

test("after a restore the sender is told what was given up on as soon as it connects, and nothing about what was over", async () => {
	const read = (await sender.say(toBob)).id;
	await bob.ack(read, (await bob.accept(read)).attempt, "recorded");
	const id = (await sender.say(toBob)).id;
	await bob.ack(id, (await bob.next("offer")).attempt, "held", "waiting");
	const file = join(mesh.dir, "backup.db");
	await mesh.admin({ cmd: "backup", file });
	await mesh.relay.stop();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
	restoreBackup(mesh.dir, file);
	await mesh.boot();

	const back = await mesh.reopen(sender);
	expect(await back.next("receipt", r => r.id === id)).toMatchObject({ state: "unconfirmed", reason: "restored" });
	expect(await back.receipts(read)).toEqual([]);
	const stranger = await mesh.open(laptop);
	expect(await stranger.receipts(id)).toEqual([]);
	// Past the time it could have arrived in, it is not news any more.
	mesh.advance(DAY);
	expect(await (await mesh.reopen(sender)).receipts(id)).toEqual([]);
});
