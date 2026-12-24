import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLOSE,
	CODE_TTL_MS,
	fitsFrame,
	generateKey,
	HOUR,
	MAX_HOPS,
	MAX_RUN_AGE_MS,
	MESSAGE_TTL_MS,
	MINUTE,
	newNonce,
	parseCode,
	parseRelayFrame,
	PROTO,
	RUNS_PER_SENDER_WINDOW_MS,
	signStatement,
	vouchMac,
} from "@omp-mesh/protocol";
import { startRelay } from "../src/server";
import { restoreBackup } from "../src/store/backup";
import { Client, type Device, Mesh, Peer } from "./harness";

let mesh: Mesh;
beforeEach(async () => {
	mesh = await Mesh.team();
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };
const SKEW = 24 * 60 * MINUTE;

async function errorThenClose(client: Client): Promise<[string, number]> {
	const error = await client.next("error");
	return [error.code, await client.closed];
}

describe("enrollment", () => {
	const hiWith = async (code: string) => {
		const client = await mesh.connect();
		client.write({ t: "hi", proto: PROTO, nonce: newNonce(), code });
		return errorThenClose(client);
	};

	test("the owners are named only for a code that can still be used", async () => {
		const code = await mesh.code("bob");
		expect((await mesh.challenge(code.id)).challenge.owners).toEqual(["github.com/acme"]);
		expect((await mesh.challenge()).challenge.owners).toEqual([]);
		await (await mesh.enroll(code, generateKey(), "laptop")).closed;
		expect((await mesh.challenge(code.id)).challenge.owners).toEqual([]);
	});

	test("a dead code gets no challenge: unknown, expired or of a removed member", async () => {
		const dead: [string, number] = ["unauthorized", CLOSE.unauthorized];
		expect(await hiWith(crypto.randomUUID())).toEqual(dead);
		const used = await mesh.code("carol");
		await (await mesh.enroll(used, generateKey(), "laptop")).closed;
		await mesh.admin({ cmd: "member-remove", name: "carol", projects: [] });
		expect(await hiWith(used.id)).toEqual(dead);
		const late = await mesh.code("bob");
		mesh.advance(CODE_TTL_MS - 1);
		expect((await mesh.challenge(late.id)).challenge.owners).toEqual(["github.com/acme"]);
		mesh.advance(1);
		expect(await hiWith(late.id)).toEqual(dead);
	});

	test("the same key may retry; another key on a used code revokes what it made", async () => {
		const code = await mesh.code("bob");
		const key = generateKey();
		const first = await (await mesh.enroll(code, key, "laptop")).next("enrolled");
		const retry = await mesh.enroll(code, key, "laptop");
		expect(await retry.next("enrolled")).toEqual(first);
		expect(await retry.closed).toBe(1000);
		const bob = await mesh.open({ member: "bob", id: first.device, name: first.name, key });

		// Both machines are told why, the first one at once and again whenever it comes back.
		expect(await errorThenClose(await mesh.enroll(code, generateKey(), "laptop"))).toEqual(["code_reused", CLOSE.revoked]);
		expect((await bob.next("error")).code).toBe("code_reused");
		expect(await bob.closed).toBe(CLOSE.revoked);
		await expect(mesh.open(bob.device)).rejects.toThrow("code_reused");
		expect(await errorThenClose(await mesh.enroll(code, key, "laptop"))).toEqual(["code_reused", CLOSE.revoked]);
	});

	test("a code lasts ten minutes, and wrong secrets do not use it up", async () => {
		// Run out while the person was still being asked.
		const late = await mesh.code("bob");
		const { client, nonce, challenge } = await mesh.challenge(late.id);
		mesh.advance(CODE_TTL_MS);
		const key = generateKey();
		const sig = signStatement(key, ["enroll", mesh.relay.relayKey, nonce, challenge.nonce, late.id, late.secret, key.publicKey, "laptop"]);
		client.write({ t: "enroll", code: late.id, secret: late.secret, key: key.publicKey, name: "laptop", sig });
		expect((await errorThenClose(client))[0]).toBe("unauthorized");

		const guessed = await mesh.code("bob");
		for (let i = 0; i < 9; i++) await (await mesh.enroll({ id: guessed.id, secret: newNonce() }, generateKey(), "laptop")).closed;
		await (await mesh.enroll(guessed, generateKey(), "laptop")).next("enrolled");
	});

	test("one source is stopped after ten failures a minute, but not from joining with a right secret", async () => {
		// Made-up codes and wrong secrets count alike.
		const known = await mesh.code("carol");
		for (let i = 0; i < 5; i++) {
			await hiWith(crypto.randomUUID());
			await (await mesh.enroll({ id: known.id, secret: newNonce() }, generateKey(), "laptop")).closed;
		}
		const refused = await mesh.connect();
		refused.write({ t: "hi", proto: PROTO, nonce: newNonce(), code: crypto.randomUUID() });
		expect(await refused.next("error")).toMatchObject({ code: "rate_limited", retry_after_ms: MINUTE });
		await (await mesh.enroll(await mesh.code("bob"), generateKey(), "laptop")).next("enrolled");
		mesh.advance(MINUTE);
		expect((await hiWith(crypto.randomUUID()))[0]).toBe("unauthorized");
	});

	test("a taken device name is numbered, and a name used before never repeats an address", async () => {
		const one = await mesh.device("bob");
		const two = await mesh.device("bob");
		expect([one.name, two.name]).toEqual(["laptop", "laptop-2"]);
		const before = (await mesh.open(one)).address;
		await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" });
		const again = await mesh.device("bob");
		expect(again.name).toBe("laptop-3");
		expect((await mesh.open(again)).address).not.toBe(before);
		// A project's name would read like the project in an address.
		expect((await mesh.device("bob", "web-app")).name).toBe("web-app-2");
	});

	test("a device invites the next one and certifies it, which clears the vouch", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		await bob.drain("devices");
		bob.write({ t: "invite" });
		const code = await bob.next("code");
		const key = generateKey();
		const vouch = vouchMac(newNonce(), mesh.relay.relayKey, key.publicKey);
		const enrolled = await (await mesh.enroll(code, key, "desk", vouch)).next("enrolled");
		expect(enrolled.member).toBe("bob");
		const pushed = await bob.next("devices");
		expect(pushed.devices.find(d => d.id === enrolled.device)?.vouch).toEqual({ code: code.id, mac: vouch });

		const desk = await mesh.open({ member: "bob", id: enrolled.device, name: enrolled.name, key });
		await desk.drain("devices");
		const sig = signStatement(bob.device.key, ["device", mesh.relay.relayKey, "bob", key.publicKey]);
		bob.write({ t: "certify", about: key.publicKey, sig });
		const certified = (await desk.next("devices")).devices.find(d => d.id === enrolled.device);
		expect(certified?.certs).toEqual([{ by: bob.device.key.publicKey, sig }]);
		expect(certified?.vouch).toBeUndefined();

		bob.write({ t: "certify", about: (await mesh.device("carol")).key.publicKey, sig });
		expect((await bob.next("error")).code).toBe("forbidden");
	});

	test("catalog_get answers the device's signature only", async () => {
		const device = await mesh.device("alice");
		for (const [key, expected] of [[device.key, "catalog"], [generateKey(), "error"]] as const) {
			const { client, nonce, challenge } = await mesh.challenge();
			client.write({ t: "catalog_get", device: device.id, sig: signStatement(key, ["catalog-get", mesh.relay.relayKey, nonce, challenge.nonce, device.id]) });
			expect((await client.next(expected)).t).toBe(expected);
			await client.closed;
		}
	});
});

describe("connections", () => {
	test("a replayed hello is refused", async () => {
		const device = await mesh.device("bob");
		const first = await mesh.challenge();
		const instance = crypto.randomUUID();
		const agent_key = newNonce();
		const sig = signStatement(device.key, ["hello", mesh.relay.relayKey, first.nonce, first.challenge.nonce, device.id, instance, agent_key, [], false]);
		const hello = { t: "hello" as const, device: device.id, instance, agent_key, projects: [], opened: false, sig };
		first.client.write(hello);
		await first.client.next("welcome");
		const replay = await mesh.connect();
		replay.write({ t: "hi", proto: PROTO, nonce: first.nonce });
		await replay.next("challenge");
		replay.write(hello);
		expect(await errorThenClose(replay)).toEqual(["unauthorized", CLOSE.unauthorized]);
	});

	test("a second process of one conversation replaces the first, with the same address", async () => {
		const device = await mesh.device("bob");
		const first = await mesh.open(device);
		const second = await mesh.open(device, { agentKey: first.agentKey });
		expect(await first.closed).toBe(CLOSE.replaced);
		expect(second.address).toBe(first.address);
		// The old socket going away must not take the conversation with it.
		const alice = await mesh.open(await mesh.device("alice"));
		expect((await alice.say({ to: first.address, project: "web-app" })).state).toBe("offered");
		await second.next("offer");
	});

	test("after hello a bad frame is answered and ignored; an oversize message closes the connection", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		for (const data of ["{", '{"t":"nope"}', '{"t":"take"}', '{"t":"hi","proto":1,"nonce":"' + newNonce() + '"}']) {
			alice.raw(data);
			expect((await alice.next("error")).code).toBe("bad_frame");
		}
		const good = alice.envelope(toBob);
		const answer = async (change: object) => {
			alice.raw(JSON.stringify({ t: "send", envelope: { ...good, ...change } }));
			const { code, id } = await alice.next("error");
			return [code, id];
		};
		expect(await answer({ body: "x".repeat(32 * 1024 + 1) })).toEqual(["too_large", good.id]);
		expect(await answer({ hops: -1 })).toEqual(["bad_frame", good.id]);
		expect(await answer({ id: "not-a-uuid" })).toEqual(["bad_frame", undefined]);
		expect((await alice.post(good)).state).toBeDefined();

		alice.raw(" ".repeat(64 * 1024 + 1));
		expect(await alice.closed).toBe(CLOSE.oversize);
		expect(alice.frames.filter(frame => frame.t === "error")).toEqual([]);
	});

	test("before hello a malformed or early frame closes only its own connection; an unknown kind closes nothing", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		const bad = await mesh.connect();
		bad.raw("{");
		expect(await errorThenClose(bad)).toEqual(["bad_frame", CLOSE.bad]);
		const early = await mesh.connect();
		early.write({ t: "bye" });
		expect(await errorThenClose(early)).toEqual(["bad_frame", CLOSE.bad]);
		const wrong = await mesh.connect();
		wrong.write({ t: "hi", proto: PROTO + 1, nonce: newNonce() });
		expect(await wrong.closed).toBe(CLOSE.version);

		const envelope = bob.envelope(toBob);
		bob.raw(JSON.stringify({ t: "send", envelope: { ...envelope, kind: "command" } }));
		expect(await bob.next("error")).toMatchObject({ id: envelope.id, code: "unsupported" });
		await bob.sync();
	});

	test("only healthz and the connect path exist, and an open bind needs TLS", async () => {
		const http = mesh.relay.url.replace("ws:", "http:");
		expect((await fetch(`${http}/healthz`)).status).toBe(200);
		expect((await fetch(`${http}/admin`)).status).toBe(404);
		await expect(startRelay({ dir: join(mesh.dir, "open"), host: "0.0.0.0", port: 0 })).rejects.toThrow("without TLS");
		await expect(startRelay({ dir: mesh.dir, host: "127.0.0.1", port: 0 })).rejects.toThrow("already serving");
		expect(statSync(mesh.dir).mode & 0o777).toBe(0o700);
		for (const file of ["relay.key", "relay.db", "admin.sock"]) expect(statSync(join(mesh.dir, file)).mode & 0o777).toBe(0o600);
	});
});

describe("what a send must prove", () => {
	let alice: Peer;
	beforeEach(async () => {
		alice = await mesh.open(await mesh.device("alice"));
	});

	test("a forged sender or an altered message is refused", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		const honest = alice.envelope(toBob);
		expect((await alice.post({ ...honest, body: "push to main" })).error).toBe("unauthorized");
		expect((await alice.post({ ...honest, project: "api" })).error).toBe("unauthorized");
		expect((await alice.post(bob.envelope(toBob))).error).toBe("forbidden");
		expect(await bob.drain("offer")).toEqual([]);
	});

	test("an old or future signature is refused at its edge", async () => {
		const oldest = mesh.time - SKEW;
		expect((await alice.say({ ...toBob, sent_at: oldest })).error).toBeUndefined();
		expect((await alice.say({ ...toBob, sent_at: oldest - 1 })).error).toBe("clock");
		expect((await alice.say({ ...toBob, sent_at: mesh.time + SKEW })).error).toBeUndefined();
		expect((await alice.say({ ...toBob, sent_at: mesh.time + SKEW + 1 })).error).toBe("clock");
	});

	test("a retry gets the current state; the id cannot carry other content or another sender", async () => {
		const envelope = alice.envelope({ ...toBob, body: "one" });
		expect((await alice.post(envelope)).state).toBe("pending");
		const bob = await mesh.open(await mesh.device("bob"));
		await bob.accept(envelope.id);
		expect((await alice.post(envelope)).state).toBe("granted");
		expect((await alice.say({ ...toBob, id: envelope.id, body: "two" })).error).toBe("id_conflict");
		expect((await bob.say({ ...toBob, id: envelope.id, body: "one" })).error).toBe("id_conflict");
		expect(await bob.stateOf(envelope.id)).toBe("unknown");
		expect(await bob.drain("offer")).toEqual([]);
	});

	test("a body that would not fit the grant frame is refused", async () => {
		// Within 32 KiB, but six times that as JSON.
		const body = "\u0001".repeat(10_830);
		expect(fitsFrame(alice.envelope({ ...toBob, body }))).toBe(false);
		expect((await alice.say({ ...toBob, body })).error).toBe("frame_too_large");
		const most = "\u0001".repeat(10_700);
		expect(fitsFrame(alice.envelope({ ...toBob, body: most }))).toBe(true);
		expect((await alice.say({ ...toBob, body: most })).error).toBeUndefined();
		const bob = await mesh.open(await mesh.device("bob"));
		const offer = await bob.next("offer");
		bob.write({ t: "take", delivery: offer.delivery, attempt: offer.attempt, run: true });
		expect((await bob.next("grant")).envelope.body).toBe(most);
	});

	test("120 sends a minute", async () => {
		const answers = [];
		for (let i = 0; i < 121; i++) answers.push((await alice.say({ to: "nobody@web-app", project: "web-app" })).error);
		expect(answers.filter(code => code === "rate_limited")).toHaveLength(1);
		expect(answers[120]).toBe("rate_limited");
		mesh.advance(MINUTE);
		expect((await alice.say(toBob)).error).toBeUndefined();
	});
});

describe("run limits", () => {
	let alice: Peer;
	let bob: Peer;
	beforeEach(async () => {
		alice = await mesh.open(await mesh.device("alice"));
		bob = await mesh.open(await mesh.device("bob"));
	});

	/** "grant" or "gone", as the relay answers a take that would start a run. */
	async function take(id: string, run = true): Promise<string> {
		const offer = await bob.next("offer", f => f.delivery === id);
		bob.write({ t: "take", delivery: id, attempt: offer.attempt, run });
		await bob.sync();
		return bob.frames.splice(bob.frames.findIndex(f => (f.t === "grant" && f.delivery === id) || (f.t === "gone" && f.delivery === id)), 1)[0].t;
	}

	test("six runs per sender in ten minutes, then held; taking without a run is not limited", async () => {
		for (let i = 0; i < 6; i++) expect(await take((await alice.say(toBob)).id)).toBe("grant");
		const seventh = (await alice.say(toBob)).id;
		expect(await take(seventh)).toBe("gone");
		expect((await alice.next("receipt", r => r.id === seventh))).toMatchObject({ state: "held", reason: "limit" });
		expect(await take((await alice.say(toBob)).id, false)).toBe("grant");
		mesh.advance(RUNS_PER_SENDER_WINDOW_MS);
		expect(await take((await alice.say(toBob)).id)).toBe("grant");
	});

	test("thirty runs an hour for one person, whoever sends and whichever device", async () => {
		await mesh.admin({ cmd: "member-add", name: "carol", projects: ["web-app"] });
		const senders = [alice, await mesh.open(await mesh.device("carol"))];
		for (const name of ["dan", "erin", "fay", "gil"]) {
			await mesh.admin({ cmd: "member-add", name, projects: ["web-app"] });
			senders.push(await mesh.open(await mesh.device(name)));
		}
		for (const sender of senders.slice(0, 5)) {
			for (let i = 0; i < 6; i++) expect(await take((await sender.say(toBob)).id)).toBe("grant");
		}
		expect(await take((await senders[5].say(toBob)).id)).toBe("gone");
		mesh.advance(HOUR);
		expect(await take((await senders[5].say(toBob)).id)).toBe("grant");
	}, 20_000);

	describe("between one person's own machines", () => {
		let desk: Peer;
		beforeEach(async () => {
			desk = await mesh.open(await mesh.device("bob", "desk"));
		});

		test("what a rate held is offered again once there is room, no more than fits, oldest first, and its sender is told once", async () => {
			for (let i = 0; i < 6; i++) expect(await take((await desk.say(toBob)).id)).toBe("grant");
			const held: string[] = [];
			for (let i = 0; i < 8; i++) held.push((await desk.say(toBob)).id);
			for (const id of held) expect(await take(id)).toBe("gone");
			await bob.drain("offer");
			mesh.advance(RUNS_PER_SENDER_WINDOW_MS - 1);
			expect(await bob.drain("offer")).toEqual([]);
			mesh.advance(6_000);
			const again = await bob.drain("offer");
			expect(again.map(offer => offer.delivery)).toEqual(held.slice(0, 6));
			for (const offer of again) bob.write({ t: "take", delivery: offer.delivery, attempt: offer.attempt, run: true });
			expect(await bob.drain("grant")).toHaveLength(6);
			mesh.advance(MINUTE);
			expect(await bob.drain("offer")).toEqual([]);
			mesh.advance(RUNS_PER_SENDER_WINDOW_MS);
			expect((await bob.drain("offer")).map(offer => offer.delivery)).toEqual(held.slice(6));
			for (const id of held) expect(await desk.receipts(id)).toEqual(["held"]);
		});

		test("a plugin that finds no room itself is asked again after a minute, not at once", async () => {
			const { id } = await desk.say(toBob);
			const first = await bob.next("offer", f => f.delivery === id);
			await bob.ack(id, first.attempt, "held", "limit");
			mesh.advance(MINUTE - 1);
			expect(await bob.drain("offer")).toEqual([]);
			mesh.advance(1);
			expect((await bob.drain("offer")).map(offer => offer.delivery)).toEqual([id]);
		});

		test("too many replies in a row, and what waits for another reason, still wait for the person", async () => {
			expect(await take((await desk.say({ ...toBob, hops: MAX_HOPS + 1 })).id)).toBe("gone");
			const { id } = await desk.say(toBob);
			await bob.ack(id, (await bob.next("offer", f => f.delivery === id)).attempt, "held", "waiting");
			mesh.advance(HOUR);
			expect(await bob.drain("offer")).toEqual([]);
		});

		test("one that a prompt fetched and that was given back unread still goes in by itself", async () => {
			for (let i = 0; i < 6; i++) await take((await desk.say(toBob)).id);
			const { id } = await desk.say(toBob);
			expect(await take(id)).toBe("gone");
			bob.write({ t: "take_held", max_bytes: 65_536 });
			const grant = await bob.next("grant", f => f.delivery === id);
			await bob.ack(id, grant.attempt, "released");
			await bob.drain("offer");
			mesh.advance(RUNS_PER_SENDER_WINDOW_MS + 6_000);
			expect(await take(id)).toBe("grant");
			expect(await desk.receipts(id)).toEqual(["held"]);
		});

		test("each conversation is told only of what a prompt there would bring in", async () => {
			const { id } = await desk.say(toBob);
			await bob.ack(id, (await bob.next("offer", f => f.delivery === id)).attempt, "held", "waiting");
			expect((await bob.drain("waiting")).at(-1)?.count).toBe(1);
			expect((await desk.drain("waiting")).at(-1)?.count ?? 0).toBe(0);
		});

		test("an old message may start a run", async () => {
			const { id } = await desk.say(toBob);
			const offer = await bob.next("offer", f => f.delivery === id);
			await bob.ack(id, offer.attempt, "released");
			mesh.advance(9 * HOUR);
			expect(await take(id)).toBe("grant");
		});
	});

	test("what a rate held of somebody else's waits for the person", async () => {
		for (let i = 0; i < 7; i++) await take((await alice.say(toBob)).id);
		await bob.drain("offer");
		mesh.advance(HOUR);
		expect(await bob.drain("offer")).toEqual([]);
	});

	test("as many replies in a row as the limit, and an age under ten minutes, may start a run", async () => {
		expect(await take((await alice.say({ ...toBob, hops: MAX_HOPS })).id)).toBe("grant");
		expect(await take((await alice.say({ ...toBob, hops: MAX_HOPS + 1 })).id)).toBe("gone");
		for (const [age, answer] of [[MAX_RUN_AGE_MS - 1, "grant"], [MAX_RUN_AGE_MS, "gone"]] as const) {
			const { id } = await alice.say(toBob);
			const offer = await bob.next("offer", f => f.delivery === id);
			await bob.ack(id, offer.attempt, "released");
			mesh.advance(age);
			expect(await take(id)).toBe(answer);
		}
	});
});

describe("revocation", () => {
	test("closes at once, withdraws what the device had not delivered and keeps it out", async () => {
		const stolen = await mesh.device("bob");
		const thief = await mesh.open(stolen);
		const alice = await mesh.open(await mesh.device("alice"));
		const taken = await alice.say(toBob);
		await thief.accept(taken.id);
		const fromThief = await thief.say({ to: "alice@web-app", project: "web-app" });
		const offer = await alice.next("offer");

		const started = performance.now();
		await mesh.admin({ cmd: "revoke", member: "bob", device: stolen.name });
		expect(await thief.closed).toBe(CLOSE.revoked);
		expect(performance.now() - started).toBeLessThan(1000);

		expect((await alice.next("gone")).delivery).toBe(fromThief.id);
		alice.write({ t: "take", delivery: fromThief.id, attempt: offer.attempt, run: true });
		expect((await alice.next("gone")).delivery).toBe(fromThief.id);
		await expect(mesh.open(stolen)).rejects.toThrow("closed");
	});

	test("a message refused after its text was seen is over, and the sender is told", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		const alice = await mesh.open(await mesh.device("alice"));
		const { id } = await alice.say(toBob);
		await bob.ack(id, (await bob.accept(id)).attempt, "refused", "untrusted");
		expect((await alice.next("receipt", r => r.id === id)).reason).toBe("untrusted");
		expect(await alice.stateOf(id)).toBe("refused");
	});

	test("the person sees which machine took their messages, and gets them all back once it is removed", async () => {
		const stolen = await mesh.device("bob");
		const thief = await mesh.open(stolen);
		const alice = await mesh.open(await mesh.device("alice"));
		// Whatever the thief says about a message, or nothing at all.
		const claims = ["recorded", "answered", "refused", undefined] as const;
		const ids: string[] = [];
		for (const claim of claims) {
			const { id } = await alice.say(toBob);
			ids.push(id);
			const grant = await thief.accept(id);
			if (claim) await thief.ack(id, grant.attempt, claim, claim === "refused" ? "untrusted" : undefined);
		}
		const bob = await mesh.open(await mesh.device("bob", "desktop"));
		const seen = await bob.next("landed");
		expect(seen.items.map(item => item.delivery)).toEqual(ids.toReversed());
		expect(new Set(seen.items.map(item => item.by))).toEqual(new Set([thief.address]));
		expect(new Set(seen.items.map(item => item.from))).toEqual(new Set([alice.address]));

		await mesh.admin({ cmd: "revoke", member: "bob", device: stolen.name });
		for (const id of ids) expect((await bob.accept(id)).envelope.id).toBe(id);
	});

	test("a message to one of its conversations goes back too, but not after a day", async () => {
		const stolen = await mesh.device("bob");
		const thief = await mesh.open(stolen);
		const alice = await mesh.open(await mesh.device("alice"));
		const old = await alice.say(toBob);
		await thief.ack(old.id, (await thief.accept(old.id)).attempt, "recorded");
		mesh.advance(MESSAGE_TTL_MS - 1000);
		const fresh = await alice.say({ to: thief.address, project: "web-app" });
		await thief.ack(fresh.id, (await thief.accept(fresh.id)).attempt, "recorded");
		mesh.advance(2000);
		await mesh.admin({ cmd: "revoke", member: "bob", device: stolen.name });
		const bob = await mesh.open(await mesh.device("bob", "desktop"), { opened: true });
		expect((await bob.accept(fresh.id)).envelope.id).toBe(fresh.id);
		expect(await bob.drain("offer")).toEqual([]);
	});
});

describe("devices added through a revoked one", () => {
	let first: Device;
	let second: Device;
	let third: Device;
	let apart: Device;

	async function addThrough(device: Device, name: string): Promise<Device> {
		const peer = await mesh.open(device);
		peer.write({ t: "invite" });
		const code = await peer.next("code");
		const key = generateKey();
		const enrolled = await (await mesh.enroll(code, key, name)).next("enrolled");
		// The machine that made the code vouches for what joined with it, as the plugin does.
		peer.write({ t: "certify", about: key.publicKey, sig: signStatement(device.key, ["device", mesh.relay.relayKey, device.member, key.publicKey]) });
		await peer.sync();
		await peer.close();
		return { member: device.member, id: enrolled.device, name: enrolled.name, key };
	}

	beforeEach(async () => {
		first = await mesh.device("bob");
		second = await addThrough(first, "second");
		third = await addThrough(second, "third");
		apart = await mesh.device("bob", "apart");
	});

	test("go with it, at once and after a restart", async () => {
		const online = [await mesh.open(second), await mesh.open(third)];
		const reply = await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" });
		expect(reply.message).toBe("revoked bob's laptop, second, third");
		for (const peer of online) expect(await peer.closed).toBe(CLOSE.revoked);
		await mesh.restart();
		for (const device of [first, second, third]) await expect(mesh.open(device)).rejects.toThrow("closed");
		await mesh.open(apart);
		const { keys } = (await Bun.file(join(mesh.dir, "revoked.json")).json()) as { keys: string[] };
		expect(keys.sort()).toEqual([first, second, third].map(d => d.key.publicKey).sort());
	});

	test("stay when asked to, and go later with what added them", async () => {
		const reply = await mesh.admin({ cmd: "revoke", member: "bob", device: "second", keepAdded: true });
		expect(reply.message).toBe("revoked bob's second\nkept, though added through second: third");
		await mesh.restart();
		await (await mesh.open(third)).close();
		// The chain still leads from the first device to the third.
		expect((await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" })).message).toBe("revoked bob's laptop, third");
	});
});

describe("what one member may have under way", () => {
	test("300 sends a minute over all conversations", async () => {
		const device = await mesh.device("alice");
		const peers = [await mesh.open(device), await mesh.open(device), await mesh.open(device)];
		const nowhere = { to: "nobody@web-app", project: "web-app" };
		for (const [index, count] of [120, 120, 60].entries()) {
			for (let i = 0; i < count; i++) expect((await peers[index].say(nowhere)).error).toBe("not_found");
		}
		expect((await peers[2].say(nowhere)).error).toBe("rate_limited");
		mesh.advance(MINUTE);
		expect((await peers[2].say(nowhere)).error).toBe("not_found");
	});

	test("500 open messages or 8 MiB of bodies, offered a few at a time", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const carol = await mesh.open(await mesh.device("carol"));
		const toCarol = { to: "bob@api", project: "api" };
		const big = "x".repeat(32 * 1024);
		for (let i = 0; i < 256; i++) {
			if (i % 100 === 99) mesh.advance(MINUTE);
			expect((await carol.say({ ...toCarol, body: big })).error).toBeUndefined();
		}
		expect((await carol.say({ ...toCarol, body: "x" })).error).toBe("too_many_open");

		for (let i = 0; i < 500; i++) {
			if (i % 100 === 0) mesh.advance(MINUTE);
			expect((await alice.say(toBob)).error).toBeUndefined();
		}
		expect((await alice.say(toBob)).error).toBe("too_many_open");

		const bob = await mesh.open(await mesh.device("bob"), { projects: ["web-app"] });
		const offers = await bob.drain("offer");
		expect(offers).toHaveLength(32);
		bob.write({ t: "take", delivery: offers[0].delivery, attempt: offers[0].attempt, run: false });
		expect(await bob.drain("offer")).toHaveLength(1);
	}, 30_000);

	test("a queue of 5000 that nobody can take costs a tick little", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const bob = await mesh.open(await mesh.device("bob"), { projects: ["api"] });
		const { id } = await alice.say({ ...toBob, body: "x".repeat(32 * 1024) });
		// Copies of one real row, as many senders would have left them; Bob is connected, but not on that project here.
		const db = new Database(join(mesh.dir, "relay.db"));
		const columns = (table: string, key: string) =>
			db
				.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`)
				.all()
				.map(c => c.name)
				.filter(name => name !== key);
		for (const [table, key] of [["envelopes", "id"], ["deliveries", "envelope_id"]] as const) {
			const rest = columns(table, key).join(", ");
			db.query(
				`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
				 INSERT INTO ${table}(${key}, ${rest}) SELECT 'copy-' || n.i, ${rest} FROM ${table}, n WHERE ${key} = ?`,
			).run(id);
		}
		const bodies = db.query("SELECT * FROM envelopes");
		const took = (run: () => void) => {
			const started = performance.now();
			run();
			return performance.now() - started;
		};
		// In turns, and the fastest of each, so that a slow or busy machine slows both: a tick must not load the bodies.
		const times = Array.from({ length: 9 }, () => [took(() => mesh.relay.tick()), took(() => bodies.all())]);
		db.close();
		const [tick, load] = [0, 1].map(which => Math.min(...times.map(pair => pair[which])));
		expect(tick).toBeLessThan(load / 2);
		expect(await bob.drain("offer")).toEqual([]);
		process.stdout.write(`tick with 5000 pending: ${tick.toFixed(1)} ms, loading them ${load.toFixed(1)} ms\n`);
	}, 30_000);
});

describe("restarts", () => {
	test("a relay killed after accepting still delivers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mesh-kill-"));
		const main = join(import.meta.dir, "../src/main.ts");
		const run = (...args: string[]) => Bun.spawn([process.execPath, main, ...args, "--dir", dir], { stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH ?? "", HOME: dir } });
		const serve = async () => {
			const child = run("serve", "--host", "127.0.0.1", "--port", "0");
			const reader = child.stdout.getReader();
			let text = "";
			while (!/serving ws:\S+\n/.test(text)) {
				const { value, done } = await reader.read();
				if (done) throw new Error("relay exited");
				text += new TextDecoder().decode(value);
			}
			reader.releaseLock();
			return { child, url: /serving (ws:\S+)/.exec(text)?.[1] ?? "" };
		};
		const cli = async (...args: string[]) => {
			const child = run(...args);
			const text = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			return text.trim();
		};
		let relay = await serve();
		try {
			await cli("project", "add", "web-app", "https://github.com/acme/web-app");
			await cli("member", "add", "alice", "--project", "web-app");
			await cli("member", "add", "bob", "--project", "web-app");
			const enroll = async (member: string): Promise<Device & { relayKey: string }> => {
				const code = parseCode(await cli("invite", "--member", member));
				if (!code) throw new Error("no code");
				const key = generateKey();
				const socket = new WebSocket(`${code.url}/v1/connect`);
				const enrolled = Promise.withResolvers<string>();
				const nonce = newNonce();
				socket.onopen = () => socket.send(JSON.stringify({ t: "hi", proto: PROTO, nonce, code: code.id }));
				socket.onmessage = event => {
					const frame = parseRelayFrame(String(event.data));
					if (frame.t === "enrolled") enrolled.resolve(frame.device);
					if (frame.t !== "challenge") return;
					const sig = signStatement(key, ["enroll", code.relayKey, nonce, frame.nonce, code.id, code.secret, key.publicKey, "laptop"]);
					socket.send(JSON.stringify({ t: "enroll", code: code.id, secret: code.secret, key: key.publicKey, name: "laptop", sig }));
				};
				return { member, id: await enrolled.promise, name: "laptop", key, relayKey: code.relayKey };
			};
			const connect = async (device: Device & { relayKey: string }) => {
				const peer = await new Peer(relay.url).ready();
				const nonce = newNonce();
				peer.write({ t: "hi", proto: PROTO, nonce });
				const challenge = await peer.next("challenge");
				const instance = crypto.randomUUID();
				const agent_key = newNonce();
				const sig = signStatement(device.key, ["hello", device.relayKey, nonce, challenge.nonce, device.id, instance, agent_key, ["web-app"], false]);
				peer.write({ t: "hello", device: device.id, instance, agent_key, projects: ["web-app"], opened: false, sig });
				peer.welcome = await peer.next("welcome");
				peer.device = device;
				peer.relayKey = device.relayKey;
				return peer;
			};
			const aliceDevice = await enroll("alice");
			const bobDevice = await enroll("bob");
			const sent = await (await connect(aliceDevice)).say(toBob);
			expect(sent.state).toBe("pending");
			relay.child.kill("SIGKILL");
			await relay.child.exited;
			relay = await serve();
			const bob = await connect(bobDevice);
			expect((await bob.accept(sent.id)).envelope.body).toBe("hello");
			expect(await cli("status")).toContain("open deliveries: 1");
			relay.child.kill("SIGTERM");
			expect((await bob.next("drain")).retry_after_ms).toBeGreaterThan(0);
			expect(await bob.closed).toBe(CLOSE.restart);
			expect(await relay.child.exited).toBe(0);
			expect(await cli("status")).toContain("the relay is not running");
		} finally {
			relay.child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a restored backup resends nothing, revives no device and reuses no address", async () => {
		const stolen = await mesh.device("bob", "stolen");
		const laptop = await mesh.device("bob");
		const aliceDevice = await mesh.device("alice");
		const alice = await mesh.open(aliceDevice);
		const before = await alice.say(toBob);
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });
		const after = await mesh.open(laptop);
		await after.accept(before.id);
		const lost = await alice.say(toBob);
		await mesh.admin({ cmd: "revoke", member: "bob", device: "stolen" });
		const oldEpoch = alice.welcome.epoch;

		await mesh.relay.stop();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
		restoreBackup(mesh.dir, file);
		await mesh.boot();

		const sender = await mesh.reopen(alice);
		expect(sender.welcome.epoch).not.toBe(oldEpoch);
		expect(await sender.stateOf(before.id)).toBe("unconfirmed");
		expect(await sender.stateOf(lost.id)).toBe("unknown");
		const bob = await mesh.open(laptop, { agentKey: after.agentKey });
		expect(await bob.drain("offer")).toEqual([]);
		const fresh = await mesh.open(laptop);
		expect(Number(fresh.address.split(".").at(-1))).toBeGreaterThan(1000);
		await expect(mesh.open(stolen)).rejects.toThrow("closed");
	});

	test("the clock of the relay does not step back", async () => {
		const alice = await mesh.open(await mesh.device("alice"));
		const bob = await mesh.open(await mesh.device("bob"));
		const sent = await alice.say(toBob);
		await mesh.relay.stop();
		mesh.time -= HOUR;
		await mesh.boot();
		const again = await mesh.reopen(bob);
		expect((await again.next("offer", f => f.delivery === sent.id)).age_s).toBeGreaterThanOrEqual(0);
	});

	test("the key file is the relay's identity across restarts", async () => {
		const key = mesh.relay.relayKey;
		await mesh.restart();
		expect(mesh.relay.relayKey).toBe(key);
	});
});
