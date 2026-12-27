import { afterEach, beforeEach, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { CLOSE, MINUTE, newNonce, OFFER_MS, PEER_MAIL_PREFIX, PEER_MAIL_V2_PREFIX, signStatement } from "@omp-mesh/protocol";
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

function open(device: Device, mail = binding(device), mail_projects = [project]) {
	return mesh.open(device, { mail, mail_projects });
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

	const bob = await mesh.reopen(offline, { mail, mail_projects: [project] });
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
	const back = await mesh.reopen(bob, { mail, mail_projects: [project, "api"] });
	expect(await alice.stateOf(first.id)).toBe("unsure");
	expect(await back.drain("offer")).toEqual([]);
	expect((await other.say(draft)).state).toBe("offered");
	expect((await alice.say({ ...draft, project: "api" })).state).toBe("offered");
	expect((await alice.say({ ...draft, to: toBob.to })).state).toBe("offered");
	await back.ack(first.id, grant.attempt, "recorded");
	expect((await back.accept(second.id)).envelope.id).toBe(second.id);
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
	expect(await alice.drain("mail_directory")).toEqual([]);
	expect(await bob.drain("mail_directory")).toEqual([]);
	await mesh.admin({ cmd: "team-remove", name: "platform", members: [name], projects: [] });
	for (const peer of [alice, bob]) {
		expect(await peer.next("mail_directory", f => f.project === project)).toMatchObject({ member: peer === alice ? "bob" : "alice", devices: [], unavailable: true });
	}
	expect((await alice.next("gone")).delivery).toBe(offered.id);
	alice.write({ t: "take", delivery: offered.id, attempt: offer.attempt, run: true });
	expect((await alice.next("gone")).delivery).toBe(offered.id);
	expect((await alice.say(direct)).error).toBe("not_found");
	await mesh.admin({ cmd: "member-add", name, projects: [project] });
	await bob.ack(granted.id, unacknowledged.attempt, "released");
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

test("device removal withdraws unread mail, notifies peers and never offers it to a replacement", async () => {
	const alice = await open(await mesh.device("alice"));
	const bob = await open(await mesh.device("bob"));
	const other = await open(await mesh.device("bob", "desk"));
	const sent = await alice.say({ ...toBob, body: body(bob.device) });
	await bob.next("offer");
	const both = await alice.say({ ...toBob, body: body(bob.device, other.device) });
	const fromBob = await bob.say({ project, to: alice.address, body: body(alice.device) });
	await alice.next("offer");
	await mesh.admin({ cmd: "revoke", member: "bob", device: bob.device.name, keepAdded: true });
	expect(await alice.stateOf(sent.id)).toBe("refused");
	expect((await alice.next("gone")).delivery).toBe(fromBob.id);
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
	expect(await alice.stateOf(id)).toBe("held");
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
	expect((await mesh.admin({ cmd: "status" })).status?.open.find(row => row.id === exact.id)?.waiting?.for).toBe(bob.address);
});
