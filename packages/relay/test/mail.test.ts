import { afterEach, beforeEach, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { CLOSE, MINUTE, newNonce, OFFER_MS, PEER_MAIL_PREFIX, PEER_MAIL_V2_PREFIX, RUNS_PER_SENDER, signStatement } from "@omp-mesh/protocol";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
const project = "web-app";
const toBob = { project, to: "bob@web-app" };

beforeEach(async () => {
	mesh = await Mesh.team();
});
afterEach(() => mesh.stop());

const point = () => createECDH("prime256v1").generateKeys().toString("base64url");

function binding(device: Device, name = device.name) {
	const encryption_key = point();
	const sig = signStatement(device.key, ["mail-device", mesh.relay.relayKey, device.member, device.id, name, device.key.publicKey, encryption_key]);
	return { encryption_key, sig };
}

async function policy(peer: Peer, others: "automatic" | "ask" | "queue", own: "automatic" | "queue" = "automatic") {
	const request = crypto.randomUUID();
	peer.write({ t: "policy", request, others, own });
	expect((await peer.next("decision", f => f.request === request)).result).toBe("ok");
}

async function inbox(peer: Peer, offset = 0) {
	const request = crypto.randomUUID();
	peer.write({ t: "inbox", request, offset });
	return peer.next("inbox", f => f.request === request);
}

async function decide(peer: Peer, delivery: string, action: "accept" | "allow" | "dismiss") {
	const request = crypto.randomUUID();
	peer.write({ t: "decide", delivery, action, request });
	return (await peer.next("decision", f => f.request === request)).result;
}

/** Existing delivery tests exercise unattended mail, independently of the default policy. */
async function open(device: Device, mail = binding(device), mail_projects = [project]) {
	const peer = await mesh.open(device, { mail, mail_projects, inbox: true });
	if (peer.welcome.vouched) await policy(peer, "automatic");
	return peer;
}

/** Check the wire refusal itself, not an error from a client waiting for a welcome that will never come. */
async function refused(device: Device, mail: ReturnType<typeof binding>) {
	const { client, nonce, challenge } = await mesh.challenge();
	const instance = crypto.randomUUID();
	const agent_key = newNonce();
	const projects = [project];
	const sig = signStatement(device.key, ["hello", mesh.relay.relayKey, nonce, challenge.nonce, device.id, instance, agent_key, projects, false]);
	client.write({ t: "hello", device: device.id, instance, agent_key, projects, opened: false, sig, mail, mail_projects: projects });
	expect((await client.next("error")).code).toBe("unauthorized");
	expect(await client.closed).toBe(CLOSE.unauthorized);
}

/** The relay sees only wrapped keys and ciphertext; it never opens either. */
function body(...devices: Device[]): string {
	const pairs = devices.map(d => [d.id, `${PEER_MAIL_PREFIX}${point()}.${randomBytes(59).toString("base64url")}`]);
	return `${PEER_MAIL_V2_PREFIX}${Buffer.from(JSON.stringify(pairs)).toString("base64url")}.${randomBytes(40).toString("base64url")}`;
}

async function status(peer: Peer, state: "idle" | "busy", held = false) {
	peer.write({ t: "status", state, private: held });
	await peer.next("pong");
}

async function certify(peer: Peer, other: Device) {
	const sig = signStatement(peer.device.key, ["device", peer.relayKey, peer.device.member, other.key.publicKey]);
	peer.write({ t: "certify", about: other.key.publicKey, sig });
	await peer.sync();
	return { by: peer.device.key.publicKey, sig };
}

async function remove(device: Device, how: string) {
	if (how === "revoke") {
		await mesh.admin({ cmd: "revoke", member: device.member, device: device.name, keepAdded: true });
		return;
	}
	const { client, nonce, challenge } = await mesh.challenge();
	const sig = signStatement(device.key, ["leave", mesh.relay.relayKey, nonce, challenge.nonce, device.id]);
	client.write({ t: "leave", device: device.id, sig });
	await client.next("left");
}

test("two previews claim nothing; one fresh grant wins and neither a prompt nor a second acceptance can take it", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const desk = await mesh.device("bob", "desk");
	const bob = await mesh.open(laptop, { inbox: true, mail: binding(laptop), mail_projects: [project] });
	const other = await mesh.open(desk, { inbox: true, mail: binding(desk), mail_projects: [project] });
	const encrypted = body(laptop, desk);
	const { id } = await alice.say({ ...toBob, body: encrypted });
	for (const reader of [bob, other]) {
		expect(await reader.next("inbox", f => f.count === 1)).toMatchObject({ own: "automatic", others: "ask", items: [] });
		expect((await inbox(reader)).items).toMatchObject([{ delivery: id, from: alice.address, expired: false }]);
		reader.write({ t: "preview", request: crypto.randomUUID(), delivery: id });
		expect((await reader.next("preview")).envelope.body).toBe(encrypted);
		reader.write({ t: "take_held", max_bytes: 65536 });
		expect(await reader.drain("grant")).toEqual([]);
		expect(await reader.drain("offer")).toEqual([]);
	}
	expect(await alice.stateOf(id)).toBe("pending");
	expect(await decide(other, id, "accept")).toBe("ok");
	expect(await decide(bob, id, "allow")).toBe("unavailable");
	const grant = await other.accept(id);
	await other.ack(id, grant.attempt, "recorded");
	expect((await inbox(bob)).count).toBe(0);
	expect((await inbox(bob)).allowances).toEqual([]);
	const next = await alice.say({ ...toBob, body: encrypted });
	expect(next.state).toBe("pending");
	expect(await decide(bob, next.id, "dismiss")).toBe("ok");
	expect(await alice.stateOf(next.id)).toBe("refused");
	expect(await decide(other, next.id, "accept")).toBe("unavailable");
});

test.each(["alice", "bob"])("the allowance survives a redundant grant loss, not offline removal and re-addition of %s", async name => {
	await mesh.admin({ cmd: "team-add", name: "platform", members: [name], projects: [project] });
	await mesh.admin({ cmd: "member-add", name: "alice", projects: ["api"] });
	const alice = await open(await mesh.device("alice"), undefined, [project, "api"]);
	const laptop = await mesh.device("bob");
	const desk = await mesh.device("bob", "desk");
	const opts = { inbox: true, mail: binding(laptop), mail_projects: [project, "api"] };
	const bob = await mesh.open(laptop, opts);
	const other = await mesh.open(desk, { inbox: true, mail: binding(desk), mail_projects: [project] });
	const first = await alice.say({ ...toBob, body: body(desk) });
	expect(await decide(other, first.id, "allow")).toBe("ok");
	await other.ack(first.id, (await other.accept(first.id)).attempt, "recorded");
	await mesh.admin({ cmd: "member-remove", name, projects: [project] });
	expect((await inbox(bob)).allowances).toEqual([{ member: "alice", project }]);
	const cross = await alice.say({ to: "bob@api", project: "api", body: body(laptop) });
	expect(cross.state).toBe("pending");
	const draft = { ...toBob, body: body(laptop) };
	const same = await alice.say(draft);
	expect((await bob.next("offer", f => f.delivery === same.id)).allowed).toBe(true);
	await bob.close();
	await mesh.admin({ cmd: "team-remove", name: "platform", members: [name], projects: [] });
	await mesh.admin({ cmd: "member-add", name, projects: [project] });
	const back = await mesh.reopen(bob, opts);
	expect(await alice.stateOf(same.id)).toBe("refused");
	expect((await inbox(back)).allowances).toEqual([]);
	const again = await alice.say(draft);
	expect(again.state).toBe("pending");
	expect((await inbox(back)).items.map(item => item.delivery)).toEqual([cross.id, again.id]);
});

test("queue on one device overrides a shared allowance, another can still take it, revoking withdraws an outstanding offer", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const desk = await mesh.device("bob", "desk");
	const bob = await mesh.open(laptop, { inbox: true, mail: binding(laptop), mail_projects: [project] });
	const other = await mesh.open(desk, { inbox: true, mail: binding(desk), mail_projects: [project] });
	await policy(bob, "queue");
	const draft = { ...toBob, body: body(laptop, desk) };
	const first = await alice.say(draft);
	expect(await decide(bob, first.id, "allow")).toBe("ok");
	await bob.ack(first.id, (await bob.accept(first.id)).attempt, "recorded");
	const next = await alice.say(draft);
	const attempt = (await other.next("offer", f => f.delivery === next.id)).attempt;
	expect(await bob.drain("offer")).toEqual([]);
	const request = crypto.randomUUID();
	bob.write({ t: "revoke", request, member: "alice", project });
	expect((await bob.next("decision", f => f.request === request)).result).toBe("ok");
	await other.next("gone", f => f.delivery === next.id);
	other.write({ t: "take", delivery: next.id, attempt, run: true });
	expect(await other.drain("grant")).toEqual([]);
	expect((await inbox(other)).items[0].delivery).toBe(next.id);
	await policy(other, "automatic");
	await other.ack(next.id, (await other.accept(next.id)).attempt, "recorded");
	const exact = await alice.say({ to: bob.address, project, body: body(laptop) });
	expect(exact.state).toBe("pending");
	expect((await inbox(other)).items).toEqual([]);
	expect(await decide(other, exact.id, "accept")).toBe("unavailable");
});

test("revoking an allowance or tightening policy does not cancel an explicitly accepted offer or grant", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const desk = await mesh.device("bob", "desk");
	const bob = await mesh.open(laptop, { inbox: true, mail: binding(laptop), mail_projects: [project] });
	const other = await mesh.open(desk, { inbox: true, mail: binding(desk), mail_projects: [project] });
	const draft = { ...toBob, body: body(laptop, desk) };

	// Create a standing allowance while laptop stays in Queue, so laptop can still Accept once.
	await policy(bob, "queue");
	const seed = await alice.say(draft);
	expect(await decide(bob, seed.id, "allow")).toBe("ok");
	await bob.ack(seed.id, (await bob.accept(seed.id)).attempt, "recorded");

	// Explicitly accept an offer on laptop, switch laptop to ask, and revoke the standing allowance while the offer is live.
	const offered = await alice.say({ to: bob.address, project, body: body(laptop) });
	expect(await decide(bob, offered.id, "accept")).toBe("ok");
	await policy(bob, "ask");
	const revokeOffer = crypto.randomUUID();
	other.write({ t: "revoke", request: revokeOffer, member: "alice", project });
	expect((await other.next("decision", f => f.request === revokeOffer)).result).toBe("ok");
	expect(await bob.drain("gone")).toEqual([]);
	const offerGrant = await bob.accept(offered.id);

	// Re-establish an allowance from desk, then revoke it and tighten laptop to queue while the explicitly accepted grant is settling.
	const second = await alice.say({ to: other.address, project, body: body(desk) });
	expect(await decide(other, second.id, "allow")).toBe("ok");
	await other.ack(second.id, (await other.accept(second.id)).attempt, "recorded");
	await policy(bob, "queue");
	const revokeGrant = crypto.randomUUID();
	other.write({ t: "revoke", request: revokeGrant, member: "alice", project });
	expect((await other.next("decision", f => f.request === revokeGrant)).result).toBe("ok");
	expect(await bob.drain("gone")).toEqual([]);
	await bob.ack(offered.id, offerGrant.attempt, "recorded");
	expect(await alice.stateOf(offered.id)).toBe("recorded");
});

test("an old reader cannot claim sealed mail, and an own-device queue blocks even take_held until acceptance", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const old = await mesh.open(laptop, { mail, mail_projects: [project] });
	const sent = await alice.say({ ...toBob, body: body(laptop) });
	expect(sent.state).toBe("pending");
	expect(await old.drain("inbox")).toEqual([]);
	expect(await old.drain("offer")).toEqual([]);
	const bob = await mesh.open(laptop, { inbox: true, mail, mail_projects: [project] });
	await policy(bob, "automatic", "queue");
	await bob.ack(sent.id, (await bob.accept(sent.id)).attempt, "recorded");
	const desk = await open(await mesh.device("bob", "desk"));
	const own = await desk.say({ to: bob.address, project, body: "queue it" });
	expect(own.state).toBe("pending");
	for (const peer of [old, bob]) {
		peer.write({ t: "take_held", max_bytes: 65536 });
		expect(await peer.drain("grant")).toEqual([]);
	}
	expect(await decide(bob, own.id, "allow")).toBe("unavailable");
	expect(await decide(bob, own.id, "accept")).toBe("ok");
	expect((await bob.accept(own.id)).envelope.body).toBe("queue it");
});

test("ten minutes ends an unaccepted wake, not a private read, and never certifies a lost grant", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const options = { inbox: true, mail: binding(laptop), mail_projects: [project] };
	const bob = await mesh.open(laptop, options);
	const encrypted = body(laptop);
	const lost = await alice.say({ ...toBob, body: encrypted });
	expect(await decide(bob, lost.id, "accept")).toBe("ok");
	await bob.accept(lost.id);
	const waiting = await alice.say({ project, to: bob.address, body: encrypted });
	await bob.close();
	mesh.advance(10 * MINUTE);
	expect(await alice.next("receipt", f => f.id === waiting.id)).toMatchObject({ state: "expired", timeout: true });
	expect(await alice.stateOf(lost.id)).toBe("unsure");
	const back = await mesh.reopen(bob, options);
	expect((await inbox(back)).items).toMatchObject([{ delivery: waiting.id, expired: true }]);
	expect(await decide(back, waiting.id, "accept")).toBe("expired");
	back.write({ t: "preview", request: crypto.randomUUID(), delivery: waiting.id });
	expect((await back.next("preview")).envelope.body).toBe(encrypted);
	expect(await alice.receipts(waiting.id)).toEqual([]);
	mesh.advance((24 * 60 - 10) * MINUTE);
	expect((await inbox(back)).count).toBe(0);
	expect(await alice.stateOf(lost.id)).toBe("unconfirmed");
});

test("only an authenticated, vouched binding is published; peers see a full ordered replacement and no private vouch data", async () => {
	const alice = await open(await mesh.device("alice"));
	const old = await mesh.open(await mesh.device("alice", "old"));
	const carol = await open(await mesh.device("carol"), undefined, ["api"]);
	const laptop = await mesh.device("bob");
	await alice.drain("mail_directory");
	await refused(laptop, binding(laptop, "other"));
	expect(await alice.drain("mail_directory")).toEqual([]);
	const first = binding(laptop);
	const bob = await open(laptop, first);
	const initial = await alice.next("mail_directory", f => f.member === "bob");
	expect(initial.project).toBe(project);
	expect(initial.devices).toEqual([{ ...first, id: laptop.id, key: laptop.key.publicKey, name: laptop.name, certs: [] }]);
	expect(await bob.next("mail_directory", f => f.project === project)).toMatchObject({ member: "alice", devices: [{ id: alice.device.id }] });
	await refused(laptop, binding(laptop));
	const desk = await mesh.device("bob", "desk", { vouched: false });
	const second = binding(desk);
	const pending = await open(desk, second);
	expect(pending.welcome.vouched).toBe(false);
	expect(await pending.drain("mail_directory")).toEqual([]);
	expect(await alice.drain("mail_directory")).toEqual([]);
	expect((await alice.say({ ...toBob, body: body(desk) })).error).toBe("not_found");
	const cert = await certify(bob, desk);
	const both = await alice.next("mail_directory");
	expect(both.revision).toBeGreaterThan(initial.revision);
	expect(both.devices).toEqual([...initial.devices, { ...second, id: desk.id, key: desk.key.publicKey, name: desk.name, certs: [cert] }]);
	expect((await pending.next("mail_directory", f => f.project === project)).member).toBe("alice");
	expect(await old.drain("mail_directory")).toEqual([]);
	const visible = await carol.drain("mail_directory");
	expect(visible.at(-1)).toMatchObject({ project: "api", member: "bob", devices: both.devices });
	expect(visible.every(f => f.project === "api" && f.member === "bob")).toBe(true);
	await mesh.admin({ cmd: "revoke", member: "bob", device: desk.name, keepAdded: true });
	const remaining = await alice.next("mail_directory");
	expect(remaining.devices).toEqual(initial.devices);
	expect(remaining.revision).toBeGreaterThan(both.revision);
	await mesh.admin({ cmd: "revoke", member: "bob", device: laptop.name, keepAdded: true });
	expect(await alice.next("mail_directory")).toMatchObject({ member: "bob", devices: [], unavailable: undefined });
});

test.each(["leave", "revoke"])("after %s only a voluntary departure preserves the endorsement, never the route", async how => {
	const laptop = await open(await mesh.device("bob"));
	const desk = await mesh.device("bob", "desk", { vouched: false });
	const next = await open(desk);
	const cert = await certify(laptop, desk);
	await policy(next, "automatic");
	const alice = await open(await mesh.device("alice"));
	const before = await alice.next("mail_directory", f => f.member === "bob");
	expect(before.devices.find(d => d.id === desk.id)?.certs).toEqual([cert]);

	await remove(laptop.device, how);
	const after = await alice.next("mail_directory", f => f.member === "bob");
	expect(after.devices.map(d => d.id)).toEqual([desk.id]);
	expect(after.devices[0].certs).toEqual(how === "leave" ? [cert] : []);
	expect((await alice.say({ ...toBob, body: body(laptop.device) })).error).toBe("not_found");
	const sent = await alice.say({ ...toBob, body: body(desk) });
	expect((await next.accept(sent.id)).envelope.id).toBe(sent.id);
});

test("offline keys and the addressed device survive restart; its current sender directory precedes presence and offers", async () => {
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	await open(laptop, mail);
	await mesh.restart();
	const alice = await open(await mesh.device("alice"));
	const snapshot = await alice.next("mail_directory", f => f.member === "bob");
	expect(snapshot.devices[0]).toMatchObject({ id: laptop.id, ...mail });
	const other = await open(await mesh.device("bob", "desk"));
	const encrypted = body(laptop);
	const sent = await alice.say({ ...toBob, body: encrypted });
	expect(sent.state).toBe("pending");
	await mesh.restart();
	const bob = await open(laptop, mail);
	await bob.sync();
	const directory = bob.frames.findIndex(f => f.t === "mail_directory" && f.member === "alice" && f.devices.some(d => d.id === alice.device.id));
	expect(directory).toBeGreaterThanOrEqual(0);
	expect(bob.frames.findIndex(f => f.t === "presence" && f.project === project)).toBeGreaterThan(directory);
	expect(bob.frames.findIndex(f => f.t === "offer" && f.delivery === sent.id)).toBeGreaterThan(directory);
	expect((await bob.accept(sent.id)).envelope.body).toBe(encrypted);
	expect(other.frames.some(f => f.t === "offer")).toBe(false);
});

test("offline mail is offered in acceptance order, even across a retry and a fresh send", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const offline = await open(laptop, mail);
	await offline.close();
	const draft = { ...toBob, body: body(laptop) };
	const first = await alice.say(draft);
	const second = await alice.say(draft);
	expect([first.state, second.state]).toEqual(["pending", "pending"]);

	const bob = await mesh.reopen(offline, { mail, mail_projects: [project], inbox: true });
	const grant = await bob.accept(first.id);
	expect(await bob.drain("offer")).toEqual([]);
	const third = await alice.say(draft);
	expect(third.state).toBe("pending");
	await bob.ack(first.id, grant.attempt, "released");
	expect(await bob.drain("offer")).toEqual([]);
	mesh.advance(OFFER_MS);
	const retry = await bob.accept(first.id);
	expect(retry.attempt).toBeGreaterThan(grant.attempt);
	await bob.ack(first.id, retry.attempt, "recorded");
	const next = await bob.accept(second.id);
	expect(await bob.drain("offer")).toEqual([]);
	await bob.ack(second.id, next.attempt, "recorded");
	expect((await bob.accept(third.id)).envelope.id).toBe(third.id);
});

test("an unsettled exact message orders only that sender, project and address", async () => {
	await mesh.admin({ cmd: "member-add", name: "alice", projects: ["api"] });
	const alice = await open(await mesh.device("alice"), undefined, [project, "api"]);
	const other = await open(await mesh.device("alice", "desk"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const bob = await open(laptop, mail, [project, "api"]);
	const draft = { project, to: bob.address, body: body(laptop) };
	const first = await alice.say(draft);
	expect(first.state).toBe("offered");
	const second = await alice.say(draft);
	expect(second.state).toBe("pending");
	const grant = await bob.accept(first.id);
	await bob.close();
	const back = await mesh.reopen(bob, { mail, mail_projects: [project, "api"], inbox: true });
	expect(await alice.stateOf(first.id)).toBe("unsure");
	expect(await back.drain("offer")).toEqual([]);
	expect((await other.say(draft)).state).toBe("offered");
	expect((await alice.say({ ...draft, project: "api" })).state).toBe("offered");
	expect((await alice.say({ ...draft, to: toBob.to })).state).toBe("offered");
	await back.ack(first.id, grant.attempt, "recorded");
	expect((await back.accept(second.id)).envelope.id).toBe(second.id);
});

test("a sibling cannot settle a live sealed grant but can recover it after disconnect", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const bob = await open(laptop, mail);
	const { id } = await alice.say({ ...toBob, body: body(laptop) });
	const { attempt } = await bob.accept(id);
	// Even a second conversation using the same process id is not the one opening the body.
	const sibling = await mesh.open(laptop, { mail, mail_projects: [project], instance: bob.instance });
	const another = await open(laptop, mail);
	for (const peer of [sibling, another]) {
		expect(peer.welcome.open).toContainEqual({ delivery: id, attempt });
		await peer.ack(id, attempt, "released");
		await peer.ack(id, attempt, "held", "waiting");
		await peer.ack(id, attempt, "recorded");
		expect(await alice.stateOf(id)).toBe("granted");
		expect(await peer.drain("offer")).toEqual([]);
	}
	await bob.close();
	expect(await alice.stateOf(id)).toBe("unsure");
	await another.ack(id, attempt, "recorded");
	expect(await alice.receipts(id)).toEqual(["recorded"]);
});

test("an ambiguous sealed wake ends unconfirmed without a prompt, retry or refunded run", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	let bob = await open(laptop, mail);
	const draft = { ...toBob, body: body(laptop) };
	for (let i = 0; i < RUNS_PER_SENDER; i++) {
		const { id } = await alice.say(draft);
		const { attempt } = await bob.accept(id);
		if (i === 0) {
			await bob.close();
			expect(await alice.stateOf(id)).toBe("unsure");
			bob = await open(laptop, mail);
		}
		await bob.ack(id, attempt, "held", "waiting");
		expect(await alice.receipts(id)).toEqual(["unconfirmed"]);
		await bob.ack(id, attempt, "recorded");
		expect(await alice.stateOf(id)).toBe("unconfirmed");
	}
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect(await bob.drain("grant")).toEqual([]);
	mesh.advance(MINUTE);
	expect(await bob.drain("offer")).toEqual([]);
	expect((await mesh.admin({ cmd: "status" })).status?.open).toEqual([]);
	const { id } = await alice.say(draft);
	const offer = await bob.next("offer", f => f.delivery === id);
	bob.write({ t: "take", delivery: id, attempt: offer.attempt, run: true });
	await bob.next("gone", f => f.delivery === id);
	expect(await alice.next("receipt", f => f.id === id)).toMatchObject({ state: "held", reason: "limit", why: "rate" });
});

test("a peer cannot downgrade, use protocol replies, smuggle another recipient or borrow access to another project", async () => {
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"), undefined, [project, "api"]);
	const desk = await open(await mesh.device("bob", "desk"));
	const encrypted = body(bob.device);
	const direct = { to: bob.address, project, body: encrypted };
	for (const draft of [
		{ ...direct, body: "plaintext" },
		{ ...direct, body: `${PEER_MAIL_PREFIX}opaque.ciphertext` },
		{ ...direct, body: `${PEER_MAIL_V2_PREFIX}malformed` },
		{ ...direct, to: "anyone@web-app" },
		{ ...direct, project: "api" },
		{ ...direct, body: body(desk.device) },
		{ ...direct, body: body(bob.device, desk.device) },
		{ ...toBob, body: body(bob.device, alice.device) },
	]) expect((await alice.say(draft)).error).toBe("not_found");
	expect((await bob.say({ project: "api", to: alice.address, body: body(alice.device) })).error).toBe("not_found");
	expect((await alice.say({ ...direct, kind: "progress" })).error).toBe("forbidden");
	expect((await alice.say({ ...direct, reply_to: crypto.randomUUID() })).error).toBe("forbidden");
	// auto is a metering hint, not a protocol reply: a woken agent can choose to send a fresh message.
	const automatic = alice.envelope(direct);
	alice.write({ t: "send", envelope: automatic, auto: true });
	const grant = await bob.accept(automatic.id);
	expect(grant.envelope.body).toBe(encrypted);
	await bob.ack(automatic.id, grant.attempt, "recorded");
	const old = await mesh.open(await mesh.device("alice", "old"));
	expect((await old.say(direct)).error).toBe("not_found");
	expect((await old.say(toBob)).state).toBe("pending");
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect(await bob.drain("grant")).toEqual([]);
	expect(await bob.drain("offer")).toEqual([]);
	const downgraded = await mesh.open(alice.device);
	expect((await downgraded.say(toBob)).error).toBe("not_found");
	const own = await bob.say({ to: desk.address, project, body: "same account" });
	expect((await desk.accept(own.id)).envelope.body).toBe("same account");
});

test("one eligible idle conversation gets the envelope; retries never escape the recipient list or exact conversation", async () => {
	const alice = await open(await mesh.device("alice"));
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const bob = await open(laptop, mail);
	const sibling = await open(laptop, mail);
	const other = await open(await mesh.device("bob", "desk"));
	await status(alice, "busy");
	await status(bob, "busy");
	const draft = { project, to: bob.address, body: body(laptop) };
	const sent = await alice.say(draft);
	expect(sent.state).toBe("pending");
	await status(bob, "idle", true);
	expect(await alice.stateOf(sent.id)).toBe("pending");
	await status(bob, "idle");
	const offer = await bob.next("offer", f => f.delivery === sent.id);
	expect(offer.sender.project).toBe(project);
	bob.write({ t: "projects", names: [project, "api"], mail_projects: [] });
	expect((await bob.next("gone")).delivery).toBe(sent.id);
	bob.write({ t: "take", delivery: sent.id, attempt: offer.attempt, run: true });
	expect((await bob.next("gone")).delivery).toBe(sent.id);
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect(await bob.drain("grant")).toEqual([]);
	mesh.advance(MINUTE);
	const here = (await alice.drain("presence")).filter(f => f.project === project).at(-1)?.peers.find(p => p.member === "bob")?.conversations;
	expect(here?.find(c => c.address === bob.address)).toMatchObject({ address: bob.address, mail: undefined });
	expect(here?.find(c => c.address === sibling.address)?.mail).toBe(true);
	bob.write({ t: "projects", names: [project, "api"], mail_projects: [project] });
	const grant = await bob.accept(sent.id);
	expect(grant.envelope.body).toBe(draft.body);
	await bob.ack(sent.id, grant.attempt, "released");
	bob.write({ t: "retire" });
	await bob.closed;
	mesh.advance(3 * MINUTE);
	expect(await sibling.drain("offer")).toEqual([]);
	expect(await other.drain("offer")).toEqual([]);
	const shared = await alice.say({ ...toBob, body: body(laptop, other.device) });
	const offers = [...await sibling.drain("offer"), ...await other.drain("offer")];
	expect(offers.map(f => f.delivery)).toEqual([shared.id]);
	mesh.advance(OFFER_MS);
	const retry = [...await sibling.drain("offer"), ...await other.drain("offer")];
	expect(retry.map(f => f.delivery)).toEqual([shared.id]);
	expect(retry[0].attempt).toBeGreaterThan(offers[0].attempt);
});

test.each(["alice", "bob"])("only the last grant of %s ends queued, offered and limited mail in both directions", async name => {
	await mesh.admin({ cmd: "team-add", name: "platform", members: [name], projects: [project] });
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"));
	const desk = await open(await mesh.device("bob", "desk"), undefined, []);
	const direct = { project, to: bob.address, body: body(bob.device) };
	const queued = await alice.say({ ...toBob, body: body(desk.device) });
	expect(queued.state).toBe("pending");
	const held = await alice.say(direct);
	await bob.ack(held.id, (await bob.next("offer")).attempt, "held", "limit");
	const behind = await alice.say(direct);
	expect(behind.state).toBe("pending");
	// A second sender can have a grant in flight while the first is rate-limited.
	const other = await open(await mesh.device("alice", "desk"));
	const granted = await other.say(direct);
	const unacknowledged = await bob.accept(granted.id);
	const offered = await bob.say({ project, to: alice.address, body: body(alice.device) });
	const offer = await alice.next("offer");
	await alice.drain("mail_directory");
	await bob.drain("mail_directory");
	await mesh.admin({ cmd: "member-remove", name, projects: [project] });
	expect(await alice.stateOf(held.id)).toBe("held");
	expect(await bob.stateOf(offered.id)).toBe("offered");
	expect(await bob.drain("gone")).toEqual([]);
	expect(await alice.drain("mail_directory")).toEqual([]);
	expect(await bob.drain("mail_directory")).toEqual([]);
	await mesh.admin({ cmd: "team-remove", name: "platform", members: [name], projects: [] });
	for (const peer of [alice, bob]) {
		expect(await peer.next("mail_directory", f => f.project === project)).toMatchObject({ member: peer === alice ? "bob" : "alice", devices: [], unavailable: true });
	}
	expect((await alice.next("gone")).delivery).toBe(offered.id);
	expect((await bob.next("gone")).delivery).toBe(granted.id);
	expect(await other.next("receipt", f => f.id === granted.id)).toMatchObject({ state: "unconfirmed", reason: "not_member" });
	alice.write({ t: "take", delivery: offered.id, attempt: offer.attempt, run: true });
	expect((await alice.next("gone")).delivery).toBe(offered.id);
	expect((await alice.say(direct)).error).toBe("not_found");
	await mesh.admin({ cmd: "member-add", name, projects: [project] });
	await bob.ack(granted.id, unacknowledged.attempt, "released");
	await bob.ack(granted.id, unacknowledged.attempt, "recorded");
	expect(await other.stateOf(granted.id)).toBe("unconfirmed");
	expect(await alice.stateOf(behind.id)).toBe("refused");
	desk.write({ t: "projects", names: [project], mail_projects: [project] });
	await desk.sync();
	mesh.advance(MINUTE);
	expect(await alice.stateOf(held.id)).toBe("refused");
	expect(await alice.stateOf(queued.id)).toBe("refused");
	expect(await bob.stateOf(offered.id)).toBe("refused");
	expect((await bob.accept((await alice.say(direct)).id)).envelope.body).toBe(direct.body);
});

test("deleting a project cancels a sealed opening before the delivery record disappears", async () => {
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"));
	const { id } = await alice.say({ ...toBob, body: body(bob.device) });
	await bob.accept(id);
	await mesh.admin({ cmd: "project-remove", name: project });
	expect((await bob.next("gone")).delivery).toBe(id);
	expect(await alice.next("receipt", f => f.id === id)).toMatchObject({ state: "unconfirmed", reason: "not_member" });
});

test.each(["leave", "revoke"])("%s moves an unread offer to another addressed device, never a granted or unsure message", async how => {
	const source = await mesh.device("alice");
	const key = binding(source);
	const alice = await open(source, key);
	const second = await open(source, key);
	const third = await open(source, key);
	const laptop = await mesh.device("bob");
	const mail = binding(laptop);
	const bob = await open(laptop, mail);
	const desk = await open(await mesh.device("bob", "desk"));
	await status(desk, "busy");
	const draft = { ...toBob, body: body(laptop, desk.device) };

	const unsure = await alice.say(draft);
	await bob.accept(unsure.id);
	await bob.close();
	expect(await alice.stateOf(unsure.id)).toBe("unsure");
	const back = await mesh.reopen(bob, { mail, mail_projects: [project], inbox: true });
	const live = await second.say(draft);
	await back.accept(live.id);
	const unread = await third.say(draft);
	const offer = await back.next("offer", f => f.delivery === unread.id);
	await status(desk, "idle");
	await remove(laptop, how);

	expect(await alice.next("receipt", f => f.id === unsure.id)).toMatchObject({ state: "unconfirmed", reason: "revoked" });
	expect(await second.next("receipt", f => f.id === live.id)).toMatchObject({ state: "unconfirmed", reason: "revoked" });
	expect((await desk.accept(unread.id)).attempt).toBeGreaterThan(offer.attempt);
	expect(await desk.drain("offer")).toEqual([]);
	expect(await alice.stateOf(unsure.id)).toBe("unconfirmed");
	expect(await second.stateOf(live.id)).toBe("unconfirmed");
});

test("device removal withdraws unread mail, notifies peers and never offers it to a replacement", async () => {
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"));
	const other = await open(await mesh.device("bob", "desk"));
	const sent = await alice.say({ ...toBob, body: body(bob.device) });
	await bob.next("offer");
	const both = await alice.say({ ...toBob, body: body(bob.device, other.device) });
	const fromBob = await bob.say({ project, to: alice.address, body: body(alice.device) });
	await alice.next("offer");
	const opening = await bob.say({ project, to: "alice@web-app", body: body(alice.device) });
	await alice.accept(opening.id);
	await mesh.admin({ cmd: "revoke", member: "bob", device: bob.device.name, keepAdded: true });
	expect(await alice.stateOf(sent.id)).toBe("refused");
	expect((await alice.drain("gone")).map(f => f.delivery).sort()).toEqual([fromBob.id, opening.id].sort());
	expect((await alice.say({ ...toBob, body: body(bob.device) })).error).toBe("not_found");
	expect((await other.accept(both.id)).envelope.to).toBe(toBob.to);
	expect(await other.drain("offer")).toEqual([]);
});

test("only a standalone, rate-checked take may read sealed mail; a local limit retries without a prompt", async () => {
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"));
	const { id } = await alice.say({ ...toBob, body: body(bob.device) });
	const offer = await bob.next("offer");
	bob.write({ t: "take", delivery: id, attempt: offer.attempt, run: false });
	expect((await bob.next("gone")).delivery).toBe(id);
	mesh.advance(OFFER_MS);
	const first = await bob.accept(id);
	await bob.ack(id, first.attempt, "held", "limit");
	expect(await alice.next("receipt", f => f.id === id)).toMatchObject({ state: "held", reason: "limit", why: "rate" });
	expect(mesh.logged.some(line => line.includes(id) && line.includes("waits (rate)"))).toBe(true);
	expect((await bob.drain("waiting")).at(-1)?.count).toBe(0);
	bob.write({ t: "take_held", max_bytes: 65_536 });
	expect(await bob.drain("grant")).toEqual([]);
	mesh.advance(MINUTE);
	const retry = await bob.accept(id);
	expect(retry.attempt).toBeGreaterThan(first.attempt);
	expect(retry.envelope.body).toBe(first.envelope.body);
	await bob.ack(id, retry.attempt, "recorded");
	const exact = await alice.say({ to: bob.address, project, body: body(bob.device) });
	const take = await bob.accept(exact.id);
	await bob.ack(exact.id, take.attempt, "held", "limit");
	bob.write({ t: "retire" });
	await bob.closed;
	expect((await mesh.admin({ cmd: "status" })).status?.open.find(row => row.id === exact.id)?.waiting).toMatchObject({ for: bob.address, rule: "rate" });
	const listed = await mesh.admin({ cmd: "api", operation: "deliveries.list", input: { state: "held" } });
	expect(JSON.parse(listed.message ?? "").items[0]).toMatchObject({ id: exact.id, why: "limit", waiting: { rule: "rate", for: bob.address } });
});
