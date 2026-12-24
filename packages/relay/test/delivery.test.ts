import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HOUR, MINUTE, OFFER_MS, RETENTION_MS } from "@omp-mesh/protocol";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
let laptop: Device;
let desk: Device;
let alice: Peer;

beforeEach(async () => {
	mesh = await Mesh.team();
	laptop = await mesh.device("bob");
	desk = await mesh.device("bob", "desk");
	alice = await mesh.open(await mesh.device("alice"));
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };

describe("offer and grant", () => {
	test("a stored message waits for its person, is offered, granted and recorded once", async () => {
		const sent = await alice.say({ ...toBob, body: "is the build green?" });
		expect(sent.state).toBe("pending");
		const bob = await mesh.open(laptop);
		const grant = await bob.accept(sent.id);
		expect(grant.may_run).toBe(true);
		expect(grant.envelope.body).toBe("is the build green?");
		expect(grant.envelope.sender).toEqual({ member: "alice", address: alice.address, device: alice.device.id, project: "web-app", on_project: true });
		expect(await alice.receipts(sent.id)).toEqual([]);
		await bob.ack(sent.id, grant.attempt, "recorded");
		expect(await alice.receipts(sent.id)).toEqual(["recorded"]);
		await bob.ack(sent.id, grant.attempt, "released");
		expect(await alice.stateOf(sent.id)).toBe("recorded");
		expect(await (await mesh.open(desk)).drain("offer")).toEqual([]);
	});

	test("two conversations opening at once get one offer and one grant", async () => {
		const sent = await alice.say(toBob);
		const [one, two] = await Promise.all([mesh.open(laptop), mesh.open(desk)]);
		const offers = [...(await one.drain("offer")), ...(await two.drain("offer"))];
		expect(offers).toHaveLength(1);
		for (const peer of [one, two]) peer.write({ t: "take", delivery: sent.id, attempt: offers[0].attempt, run: true });
		const grants = [...(await one.drain("grant")), ...(await two.drain("grant"))];
		expect(grants).toHaveLength(1);
	});

	test("a question to anyone gets one offer and one grant when two people open at once", async () => {
		const sent = await alice.say({ to: "anyone@api", project: "api" });
		expect(sent.state).toBe("pending");
		const carols = await mesh.device("carol");
		const [bob, carol] = await Promise.all([mesh.open(laptop, { projects: ["api"] }), mesh.open(carols, { projects: ["api"] })]);
		const offers = [...(await bob.drain("offer")), ...(await carol.drain("offer"))];
		expect(offers).toHaveLength(1);
		for (const peer of [bob, carol]) peer.write({ t: "take", delivery: sent.id, attempt: offers[0].attempt, run: true });
		const grants = [...(await bob.drain("grant")), ...(await carol.drain("grant"))];
		expect(grants).toHaveLength(1);
	});

	test("an offer not taken in time moves to another conversation, and the old attempt is void", async () => {
		const first = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		expect(sent.state).toBe("offered");
		const offer = await first.next("offer");
		const second = await mesh.open(desk);
		mesh.advance(OFFER_MS - 1);
		expect(await second.drain("offer")).toEqual([]);
		mesh.advance(1);
		expect((await first.next("gone")).delivery).toBe(sent.id);
		const again = await second.next("offer");
		expect(again.attempt).toBe(offer.attempt + 1);
		first.write({ t: "take", delivery: sent.id, attempt: offer.attempt, run: true });
		expect((await first.next("gone")).delivery).toBe(sent.id);
		second.write({ t: "take", delivery: sent.id, attempt: again.attempt, run: true });
		expect((await second.next("grant")).attempt).toBe(again.attempt);
	});

	test("a released offer is not handed straight back", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		const offer = await bob.next("offer");
		await bob.ack(sent.id, offer.attempt, "released");
		expect(await bob.drain("offer")).toEqual([]);
		mesh.advance(OFFER_MS);
		expect((await bob.next("offer")).attempt).toBe(offer.attempt + 1);
	});

	test("a refusal is final and carries the plugin's reason", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		const offer = await bob.next("offer");
		await bob.ack(sent.id, offer.attempt, "refused", "own_devices_only");
		const receipt = await alice.next("receipt", r => r.id === sent.id);
		expect(receipt).toMatchObject({ state: "refused", reason: "own_devices_only" });
		mesh.advance(OFFER_MS);
		expect(await bob.drain("offer")).toEqual([]);
	});

	test("a refusal repeated without its reason is not told as a person's drop", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		await bob.ack(sent.id, (await bob.next("offer")).attempt, "refused");
		expect(await alice.next("receipt", r => r.id === sent.id)).toMatchObject({ state: "refused", reason: "untrusted" });
	});

	test("an answered question is told to the sender", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		const grant = await bob.accept(sent.id);
		await bob.ack(sent.id, grant.attempt, "answered");
		expect(await alice.receipts(sent.id)).toEqual(["answered"]);
	});
});

describe("held", () => {
	test("held by the plugin, it enters only with the person's prompt, in any of their conversations", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		const offer = await bob.next("offer");
		await bob.ack(sent.id, offer.attempt, "held", "waiting");
		expect(await alice.receipts(sent.id)).toEqual(["held"]);
		mesh.advance(OFFER_MS);
		expect(await bob.drain("offer")).toEqual([]);
		await bob.close();
		const other = await mesh.open(desk);
		other.write({ t: "take_held", max_bytes: 65536 });
		const grant = await other.next("grant");
		expect(grant).toMatchObject({ delivery: sent.id, may_run: false });
		// Released from a prompt that had already ended, it waits for the next one.
		await other.ack(sent.id, grant.attempt, "released");
		expect(await other.drain("offer")).toEqual([]);
		expect(await alice.stateOf(sent.id)).toBe("held");
	});

	test("take_held stops before the byte limit, oldest first", async () => {
		const ids: string[] = [];
		for (const letter of ["a", "b", "c"]) {
			ids.push((await alice.say({ ...toBob, body: letter.repeat(100) })).id);
			mesh.time += 1;
		}
		const bob = await mesh.open(laptop, { projects: [] });
		bob.write({ t: "projects", names: ["web-app"] });
		await bob.drain("offer");
		for (const id of ids) await bob.ack(id, 1, "held", "waiting");
		bob.write({ t: "take_held", max_bytes: 200 });
		expect((await bob.drain("grant")).map(g => g.delivery)).toEqual(ids.slice(0, 2));
	});
});

describe("a connection lost after the grant", () => {
	let bob: Peer;
	let id: string;
	let attempt: number;
	beforeEach(async () => {
		bob = await mesh.open(laptop);
		id = (await alice.say(toBob)).id;
		attempt = (await bob.accept(id)).attempt;
		await bob.close();
		expect(await alice.receipts(id)).toEqual(["unsure"]);
	});

	test("stays with its device: no other conversation is offered it, and a lost acknowledgement settles it later", async () => {
		const other = await mesh.open(desk);
		mesh.advance(5 * MINUTE);
		expect(await other.drain("offer")).toEqual([]);
		// Another device cannot settle it.
		await other.ack(id, attempt, "released");
		expect(await alice.stateOf(id)).toBe("unsure");
		await mesh.restart();
		const sender = await mesh.reopen(alice);
		const back = await mesh.open(laptop);
		expect(back.welcome.open).toEqual([{ delivery: id, attempt }]);
		expect(await back.drain("offer")).toEqual([]);
		await back.ack(id, attempt, "recorded");
		expect(await sender.stateOf(id)).toBe("recorded");
	});

	test("the same process still holding it is granted again", async () => {
		const back = await mesh.reopen(bob);
		await back.ack(id, attempt, "queued");
		expect(await alice.stateOf(id)).toBe("granted");
	});

	test("another process cannot claim it is still queued", async () => {
		const back = await mesh.reopen(bob, { instance: crypto.randomUUID() });
		await back.ack(id, attempt, "queued");
		expect(await alice.stateOf(id)).toBe("unsure");
	});

	test("proven unread it is offered again", async () => {
		const back = await mesh.reopen(bob);
		await back.ack(id, attempt, "released");
		mesh.advance(OFFER_MS);
		expect((await back.next("offer")).attempt).toBe(attempt + 1);
	});

	test("unsettled at expiry it is unconfirmed, and a late proof still counts", async () => {
		mesh.advance(24 * HOUR);
		expect(await alice.receipts(id)).toEqual(["unconfirmed"]);
		const back = await mesh.reopen(bob);
		await back.ack(id, attempt, "recorded");
		expect(await alice.receipts(id)).toEqual(["recorded"]);
	});
});

describe("time runs out", () => {
	test("unread mail expires, offered or held or stored", async () => {
		const stored = await alice.say(toBob);
		mesh.advance(24 * HOUR - 1);
		expect(await alice.stateOf(stored.id)).toBe("pending");
		mesh.advance(1);
		expect(await alice.receipts(stored.id)).toEqual(["expired"]);
		const bob = await mesh.open(laptop);
		expect(await bob.drain("offer")).toEqual([]);
		const held = await alice.say(toBob);
		await bob.ack(held.id, (await bob.next("offer")).attempt, "held");
		const offered = await alice.say(toBob);
		await bob.next("offer");
		mesh.advance(24 * HOUR);
		expect(await alice.stateOf(held.id)).toBe("expired");
		expect(await alice.stateOf(offered.id)).toBe("expired");
	});

	test("a grant may be settled for an hour past expiry, then is unconfirmed", async () => {
		const bob = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		await bob.accept(sent.id);
		mesh.advance(25 * HOUR - 1);
		expect(await alice.stateOf(sent.id)).toBe("granted");
		mesh.advance(1);
		expect(await alice.stateOf(sent.id)).toBe("unconfirmed");
	});

	test("finished mail is forgotten after the retention time", async () => {
		const sent = await alice.say(toBob);
		mesh.advance(RETENTION_MS);
		expect(await alice.stateOf(sent.id)).toBe("unknown");
	});
});

describe("an offer whose conversation goes away", () => {
	test.each(["lost", "retire", "projects"] as const)("is free again after %s", async how => {
		const first = await mesh.open(laptop);
		const sent = await alice.say(toBob);
		await first.next("offer");
		if (how === "lost") await first.close();
		else if (how === "retire") {
			first.write({ t: "retire" });
			await first.closed;
		} else {
			first.write({ t: "projects", names: ["api"] });
			await first.next("gone");
		}
		expect(await alice.stateOf(sent.id)).toBe("pending");
		const second = await mesh.open(desk);
		expect((await second.next("offer")).delivery).toBe(sent.id);
	});

	test("but a grant retired without settling is unsure, and one left by a project switch stays", async () => {
		const first = await mesh.open(laptop);
		const switched = await alice.say(toBob);
		await first.accept(switched.id);
		first.write({ t: "projects", names: ["api"] });
		await first.sync();
		expect(await alice.stateOf(switched.id)).toBe("granted");
		first.write({ t: "retire" });
		await first.closed;
		expect(await alice.stateOf(switched.id)).toBe("unsure");
	});
});

test("status is answered after everything earlier frames caused", async () => {
	const bob = await mesh.open(laptop);
	const held = (await alice.say(toBob)).id;
	await bob.ack(held, (await bob.next("offer")).attempt, "held");
	bob.write({ t: "projects", names: [] });
	const waiting = (await alice.say(toBob)).id;
	await bob.sync();
	bob.frames.length = 0;
	bob.write({ t: "projects", names: ["web-app"] });
	bob.write({ t: "take_held", max_bytes: 65536 });
	bob.write({ t: "status", state: "busy" });
	await bob.next("pong");
	// Everything the three frames caused is here already, with nothing to wait for.
	expect(bob.frames.filter(f => f.t === "welcome")).toHaveLength(1);
	expect(bob.frames.filter(f => f.t === "offer").map(f => f.delivery)).toEqual([waiting]);
	expect(bob.frames.filter(f => f.t === "grant").map(f => f.delivery)).toEqual([held]);
});

test("a welcome is pushed again only when it changed", async () => {
	const bob = await mesh.open(laptop);
	await bob.drain("welcome");
	await mesh.admin({ cmd: "project-add", name: "docs", remotes: ["https://github.com/acme/docs"], hidden: false });
	await mesh.admin({ cmd: "member-add", name: "bob", projects: ["web-app"] });
	expect(await bob.drain("welcome")).toEqual([]);
	await mesh.admin({ cmd: "member-remove", name: "bob", projects: ["api"] });
	expect((await bob.drain("welcome")).map(w => w.visiting)).toEqual([["api"]]);
});

test("a prompt also collects mail that was never offered", async () => {
	const sent = await alice.say(toBob);
	const bob = await mesh.open(laptop, { projects: [] });
	bob.write({ t: "projects", names: ["web-app"] });
	const offer = await bob.next("offer");
	await bob.ack(sent.id, offer.attempt, "released");
	bob.write({ t: "take_held", max_bytes: 65536 });
	expect((await bob.next("grant")).delivery).toBe(sent.id);
});

test("removing a member revokes their devices and refuses their mail", async () => {
	const bob = await mesh.open(laptop);
	const sent = await alice.say(toBob);
	await mesh.admin({ cmd: "member-remove", name: "bob", projects: [] });
	expect(await bob.closed).toBe(4003);
	expect(await alice.stateOf(sent.id)).toBe("refused");
	expect((await alice.say(toBob)).error).toBe("not_found");
});

test("mail for a revoked conversation goes to the person's other one", async () => {
	const stolen = await mesh.open(laptop);
	const other = await mesh.open(desk);
	await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" });
	await stolen.closed;
	const sent = await alice.say({ to: stolen.address, project: "web-app" });
	expect((await other.next("offer")).delivery).toBe(sent.id);
});

test("taking a person off a project refuses what they have not read", async () => {
	const bob = await mesh.open(laptop);
	const offered = await alice.say(toBob);
	const granted = await alice.say(toBob);
	await bob.accept(granted.id);
	await mesh.admin({ cmd: "member-remove", name: "bob", projects: ["web-app"] });
	expect((await alice.next("receipt", r => r.id === offered.id)).reason).toBe("not_member");
	expect((await bob.next("gone")).delivery).toBe(offered.id);
	expect(await alice.stateOf(granted.id)).toBe("granted");
	expect((await bob.next("welcome")).joined).toEqual(["api"]);
});
