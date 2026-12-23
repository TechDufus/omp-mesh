/** Who a name and a machine stand for, and what somebody may learn of what they have no access to. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { generateKey, HOUR, newNonce, parseCatalog, PROTO, signStatement, verifyStatement, vouchMac } from "@omp-mesh/protocol";
import { restoreBackup } from "../src/store/backup";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;

beforeEach(async () => {
	mesh = await Mesh.team();
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };

/** `by` signs that `about` is another machine of the same person, as the plugin does. */
async function certify(peer: Peer, about: Device): Promise<void> {
	peer.write({ t: "certify", about: about.key.publicKey, sig: signStatement(peer.device.key, ["device", mesh.relay.relayKey, peer.device.member, about.key.publicKey]) });
	await peer.sync();
}

const revoke = (member: string, device: string) => mesh.admin({ cmd: "revoke", member, device, keepAdded: true });

const machines = async (member: string) =>
	(await mesh.admin({ cmd: "status" })).status?.members
		.find(each => each.name === member)
		?.devices.map(d => ({ name: d.name, revoked: d.revoked, vouched: d.vouched }))
		.sort((a, b) => a.name.localeCompare(b.name));

describe("a member's name", () => {
	test("is never given to another person; bringing the same one back is its own command", async () => {
		const old = await mesh.device("alice");
		await mesh.admin({ cmd: "member-remove", name: "alice", projects: [] });

		const refusal = async (request: Parameters<Mesh["request"]>[0]) => {
			const reply = await mesh.request(request);
			return reply.ok ? undefined : reply.error;
		};
		const again = await refusal({ cmd: "member-add", name: "alice", projects: ["web-app"] });
		expect(again).toContain("was a member and was removed");
		expect(again).toContain("member add alice-2 --project");
		expect(await refusal({ cmd: "invite", member: "alice" })).toContain("member restore alice");
		await mesh.admin({ cmd: "member-add", name: "alice-2", projects: ["web-app"] });

		await mesh.admin({ cmd: "member-restore", name: "alice" });
		const restored = (await mesh.admin({ cmd: "status" })).status?.members.find(member => member.name === "alice");
		expect([restored?.projects, restored?.devices.map(d => d.revoked)]).toEqual([[], [true]]);
		await expect(mesh.open(old)).rejects.toThrow("removed");
		expect(await refusal({ cmd: "member-restore", name: "alice" })).toBe("alice was not removed");
	});

	test("is in the signed challenge of an open code, and of no other", async () => {
		const code = await mesh.code("bob");
		const named = async (id?: string) => {
			const { nonce, challenge } = await mesh.challenge(id);
			const statement = ["challenge", mesh.relay.relayKey, nonce, challenge.nonce, challenge.owners, challenge.member ?? ""] as const;
			expect(verifyStatement(mesh.relay.relayKey, [...statement], challenge.sig)).toBe(true);
			return challenge.member;
		};
		expect(await named(code.id)).toBe("bob");
		expect(await named()).toBeUndefined();
		await (await mesh.enroll(code, generateKey(), "laptop")).closed;
		expect(await named(code.id)).toBeUndefined();
	});
});

describe("a hidden project", () => {
	const version = async (peer: Peer) => parseCatalog((await peer.drain("catalog")).at(-1)!.payload).version;

	test("changes nothing that somebody outside it is sent", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const before = await version(alice);
		// Whatever her own arrival still had to tell her.
		mesh.advance(HOUR);
		await alice.sync();
		alice.frames.length = 0;
		await mesh.admin({ cmd: "project-add", name: "apollo", remotes: ["https://github.com/acme/apollo"], hidden: true });
		await mesh.admin({ cmd: "member-add", name: "carol", projects: ["apollo"] });
		mesh.advance(HOUR);
		await alice.sync();
		expect(alice.frames).toEqual([]);

		await mesh.admin({ cmd: "project-add", name: "docs", remotes: ["https://github.com/acme/docs"], hidden: false });
		expect(await version(alice)).toBeGreaterThan(before);
	});

	test("keeps its name free for the machines of those who cannot see it", async () => {
		expect((await mesh.device("bob", "secret")).name).toBe("secret");
		expect((await mesh.device("carol", "secret")).name).toBe("secret-2");
		expect((await mesh.device("alice", "web-app")).name).toBe("web-app-2");
	});

	test("versions only rise, also across a restore", async () => {
		const device = await mesh.device("alice");
		const first = await mesh.open(device);
		const old = await version(first);
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		mesh.advance(HOUR);
		await mesh.admin({ cmd: "project-add", name: "docs", remotes: ["https://github.com/acme/docs"], hidden: false });
		const newer = await version(first);
		expect(newer).toBeGreaterThan(old);

		await mesh.relay.stop();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
		restoreBackup(mesh.dir, file);
		mesh.time += HOUR;
		await mesh.boot();
		expect(await version(await mesh.reopen(first))).toBeGreaterThan(newer);
	});
});

describe("a machine nobody has vouched for", () => {
	let laptop: Device;
	let desk: Device;
	let alice: Peer;

	beforeEach(async () => {
		laptop = await mesh.device("bob");
		alice = await mesh.open(await mesh.device("alice"));
		desk = await mesh.device("bob", "desk", { vouched: false });
	});

	test("gets no mail, nobody's presence and no history, sends nothing, and is not seen", async () => {
		const waiting = await alice.say(toBob);
		const phone = await mesh.open(desk);
		expect(phone.welcome.vouched).toBe(false);
		mesh.advance(HOUR);
		await phone.sync();
		expect(phone.frames.map(frame => frame.t).filter(t => ["offer", "presence", "landed", "waiting", "receipt"].includes(t))).toEqual([]);
		phone.write({ t: "take_held", max_bytes: 64 * 1024 });
		expect(await phone.drain("grant")).toEqual([]);
		expect((await phone.say({ to: "alice@web-app", project: "web-app" })).error).toBe("unvouched");
		phone.write({ t: "invite" });
		expect((await phone.next("error")).code).toBe("unvouched");
		expect((await alice.say({ to: phone.address, project: "web-app" })).error).toBe("not_found");
		mesh.advance(HOUR);
		const seen = (await alice.drain("presence")).flatMap(frame => frame.peers).filter(peer => peer.member === "bob");
		expect(seen.flatMap(peer => peer.conversations)).toEqual([]);
		expect(await machines("bob")).toEqual([
			{ name: "desk", revoked: false, vouched: false },
			{ name: "laptop", revoked: false, vouched: true },
		]);
		expect(await alice.stateOf(waiting.id)).toBe("pending");
	});

	test("is let in as soon as another of theirs vouches for it, without reconnecting", async () => {
		const phone = await mesh.open(desk);
		const sent = await alice.say(toBob);
		expect(await phone.drain("offer")).toEqual([]);
		const first = await mesh.open(laptop, { projects: [] });
		await certify(first, desk);
		expect((await phone.next("welcome")).vouched).toBe(true);
		await phone.next("presence");
		await phone.next("landed");
		expect((await phone.accept(sent.id)).envelope.body).toBe("hello");
	});

	test("cannot vouch another in; what it signed counts once it is vouched for itself", async () => {
		const tablet = await mesh.device("bob", "tablet", { vouched: false });
		await certify(await mesh.open(desk), tablet);
		expect((await mesh.open(tablet)).welcome.vouched).toBe(false);
		await certify(await mesh.open(laptop), desk);
		expect((await mesh.open(tablet)).welcome.vouched).toBe(true);
	});

	test("is let in when it is the only one left", async () => {
		const phone = await mesh.open(desk);
		const sent = await alice.say(toBob);
		await revoke("bob", "laptop");
		expect((await phone.next("welcome")).vouched).toBe(true);
		expect((await phone.accept(sent.id)).envelope.body).toBe("hello");
	});

	test("which joined with a code from another machine waits only until that one is connected, and loses nothing", async () => {
		await revoke("bob", "desk");
		const maker = await mesh.open(laptop, { projects: ["web-app"] });
		maker.write({ t: "invite" });
		const code = await maker.next("code");
		await maker.close();
		const key = generateKey();
		const vouch = newNonce();
		const enrolled = await (await mesh.enroll(code, key, "studio", vouchMac(vouch, mesh.relay.relayKey, key.publicKey))).next("enrolled");
		const studio: Device = { member: "bob", id: enrolled.device, name: enrolled.name, key };
		const sent = await alice.say(toBob);
		const phone = await mesh.open(studio);
		expect(phone.welcome.vouched).toBe(false);

		const back = await mesh.open(laptop, { projects: [] });
		expect((await back.next("devices")).devices.find(d => d.id === studio.id)?.vouch).toBeDefined();
		await certify(back, studio);
		expect((await phone.next("welcome")).vouched).toBe(true);
		expect((await phone.accept(sent.id)).envelope.body).toBe("hello");
	});

	test("the invite that would make one says so", async () => {
		const reply = await mesh.admin({ cmd: "invite", member: "bob" });
		expect(reply.warning).toContain("gets no messages");
		const client = await mesh.connect();
		client.write({ t: "hi", proto: PROTO, nonce: newNonce() });
		await client.next("challenge");
	});
});
