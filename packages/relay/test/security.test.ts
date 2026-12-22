import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLOSE,
	CODE_TTL_MS,
	generateKey,
	HOUR,
	MAX_RUN_AGE_MS,
	MINUTE,
	newNonce,
	parseCode,
	parseRelayFrame,
	PROTO,
	RETRY_MS,
	RUNS_PER_SENDER_WINDOW_MS,
	signStatement,
	vouchMac,
} from "@omp-mesh/protocol";
import { startRelay } from "../src/server";
import { Client, type Device, Mesh, Peer } from "./harness";

let mesh: Mesh;
beforeEach(async () => {
	mesh = await Mesh.team();
});
afterEach(() => mesh.stop());

const toBob = { to: "bob@web-app", project: "web-app" };
const SKEW = 5 * MINUTE;

async function errorThenClose(client: Client): Promise<[string, number]> {
	const error = await client.next("error");
	return [error.code, await client.closed];
}

describe("enrollment", () => {
	test("the owners are named only for a code that can still be used", async () => {
		const code = await mesh.code("bob");
		expect((await mesh.challenge(code.id)).challenge.owners).toEqual(["github.com/acme"]);
		expect((await mesh.challenge()).challenge.owners).toEqual([]);
		await (await mesh.enroll(code, generateKey(), "laptop")).closed;
		expect((await mesh.challenge(code.id)).challenge.owners).toEqual([]);
	});

	test("the same key may retry; another key on a used code revokes what it made", async () => {
		const code = await mesh.code("bob");
		const key = generateKey();
		const first = await (await mesh.enroll(code, key, "laptop")).next("enrolled");
		const retry = await mesh.enroll(code, key, "laptop");
		expect(await retry.next("enrolled")).toEqual(first);
		expect(await retry.closed).toBe(1000);
		const bob = await mesh.open({ member: "bob", id: first.device, name: first.name, key });

		expect(await errorThenClose(await mesh.enroll(code, generateKey(), "laptop"))).toEqual(["unauthorized", CLOSE.unauthorized]);
		expect(await bob.closed).toBe(CLOSE.revoked);
		await expect(mesh.open(bob.device)).rejects.toThrow("closed");
	});

	test("a code lasts ten minutes and survives only four wrong secrets", async () => {
		const late = await mesh.code("bob");
		mesh.advance(CODE_TTL_MS);
		expect((await errorThenClose(await mesh.enroll(late, generateKey(), "laptop")))[0]).toBe("unauthorized");

		const guessed = await mesh.code("bob");
		for (let i = 0; i < 5; i++) await (await mesh.enroll({ id: guessed.id, secret: newNonce() }, generateKey(), "laptop")).closed;
		expect((await errorThenClose(await mesh.enroll(guessed, generateKey(), "laptop")))[0]).toBe("unauthorized");
	});

	test("one source is stopped after ten failures a minute", async () => {
		for (let i = 0; i < 10; i++) await (await mesh.enroll({ id: crypto.randomUUID(), secret: newNonce() }, generateKey(), "laptop")).closed;
		const good = await mesh.code("bob");
		expect((await errorThenClose(await mesh.enroll(good, generateKey(), "laptop")))[0]).toBe("rate_limited");
		mesh.advance(MINUTE);
		await (await mesh.enroll(good, generateKey(), "laptop")).next("enrolled");
	});

	test("a taken device name is numbered, and a name used before never repeats an address", async () => {
		const one = await mesh.device("bob");
		const two = await mesh.device("bob");
		expect([one.name, two.name]).toEqual(["laptop", "laptop-2"]);
		const before = (await mesh.open(one)).address;
		await mesh.admin({ cmd: "revoke", member: "bob", device: "laptop" });
		const again = await mesh.device("bob");
		expect(again.name).toBe("laptop");
		expect((await mesh.open(again)).address).not.toBe(before);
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

	test("a malformed or early frame closes only its own connection; an unknown kind closes nothing", async () => {
		const bob = await mesh.open(await mesh.device("bob"));
		const bad = await mesh.open(await mesh.device("alice"));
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
		const oldest = mesh.time - RETRY_MS - SKEW;
		expect((await alice.say({ ...toBob, sent_at: oldest })).error).toBeUndefined();
		expect((await alice.say({ ...toBob, sent_at: oldest - 1 })).error).toBe("forbidden");
		expect((await alice.say({ ...toBob, sent_at: mesh.time + SKEW })).error).toBeUndefined();
		expect((await alice.say({ ...toBob, sent_at: mesh.time + SKEW + 1 })).error).toBe("forbidden");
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
		expect((await alice.say({ ...toBob, body: "\u0001".repeat(10_830) })).error).toBe("too_large");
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

	test("four hops and an age under ten minutes may start a run", async () => {
		expect(await take((await alice.say({ ...toBob, hops: 4 })).id)).toBe("grant");
		expect(await take((await alice.say({ ...toBob, hops: 5 })).id)).toBe("gone");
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
		expect((await alice.next("receipt", r => r.id === taken.id && r.state === "unconfirmed")).reason).toBe("revoked");
		await expect(mesh.open(stolen)).rejects.toThrow("closed");
	});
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
		for (const suffix of ["-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
		copyFileSync(file, join(mesh.dir, "relay.db"));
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
