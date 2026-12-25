/** Joining, connecting and leaving: who is believed, and what a person is told when it does not work. */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import { type ClientFrame, CLOSE, type EnrollCode, generateKey, type KeyPair, newNonce, newSecret, PROTO, parseClientFrame, type RelayFrame, signStatement, verifyStatement } from "@omp-mesh/protocol";
import { RelayStore } from "../src/config";
import { join, leaveRelay, Link, type LinkState } from "../src/link";

const OWNERS = ["github.com/acme"];

let root: string;
let real: KeyPair;
/** The key the server proves; another than `real` makes it an impostor. */
let proves: KeyPair;
let heard: ClientFrame[];
let server: Bun.Server<undefined>;
/** Answers `hi`; undefined sends the challenge of a relay. */
let greet: ((socket: Bun.ServerWebSocket<undefined>) => void) | undefined;
/** Answers what follows the challenge. */
let answer: (socket: Bun.ServerWebSocket<undefined>, frame: ClientFrame, nonces: { client: string; relay: string }) => void;

const say = (socket: Bun.ServerWebSocket<undefined>, frame: RelayFrame) => void socket.send(JSON.stringify(frame));
const refuse = (frame: Omit<Extract<RelayFrame, { t: "error" }>, "t">, close: number) => (socket: Bun.ServerWebSocket<undefined>) => {
	say(socket, { t: "error", ...frame });
	socket.close(close);
};

function serve(tls?: { cert: string; key: string }): Bun.Server<undefined> {
	const nonces = { client: "", relay: "" };
	return Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		...(tls ? { tls } : {}),
		fetch: (request, self) => (self.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			message(socket, data) {
				const frame = parseClientFrame(String(data));
				heard.push(frame);
				if (frame.t !== "hi") return answer(socket, frame, nonces);
				if (greet) return greet(socket);
				nonces.client = frame.nonce;
				nonces.relay = newNonce();
				// An impostor can claim the real key; what it cannot do is sign with it.
				say(socket, { t: "challenge", relay_key: real.publicKey, nonce: nonces.relay, owners: OWNERS, member: "alice", sig: signStatement(proves, ["challenge", real.publicKey, frame.nonce, nonces.relay, OWNERS, "alice"]) });
			},
		},
	});
}

beforeEach(() => {
	root = mkdtempSync(path(tmpdir(), "mesh-link-"));
	real = proves = generateKey();
	heard = [];
	greet = undefined;
	answer = socket => socket.close();
	server = serve();
});
afterEach(async () => {
	await server.stop(true);
	rmSync(root, { recursive: true, force: true });
});

const code = (): EnrollCode => ({ id: Bun.randomUUIDv7(), secret: newSecret(), relayKey: real.publicKey, url: `ws://127.0.0.1:${server.port}` });
const enroll = (same = code()) => join(root, same, "laptop", async () => true);

function joined(url = `ws://127.0.0.1:${server.port}`): { store: RelayStore; key: KeyPair } {
	const key = generateKey();
	const store = RelayStore.create(
		root,
		{ key: real.publicKey, url, member: "alice", device: Bun.randomUUIDv7(), deviceName: "laptop", owners: OWNERS, checkouts: {}, trusted: [key.publicKey], minted: {} },
		key,
	);
	return { store, key };
}

/** Connects until the link reaches a state other than up, and says what it tells the person then. */
async function refused(store: RelayStore): Promise<{ state: LinkState; problem: string | undefined; frames: RelayFrame[]; described: boolean }> {
	const reached = Promise.withResolvers<LinkState>();
	const frames: RelayFrame[] = [];
	let described = false;
	const link = new Link(store, {
		hello: () => {
			described = true;
			return { agentKey: newNonce(), projects: ["web-app"], opened: true };
		},
		frame: frame => frames.push(frame),
		state: state => {
			if (state !== "up") reached.resolve(state);
		},
		lost: () => {},
		failed: () => {},
	});
	link.start();
	const state = await reached.promise;
	const problem = link.problem;
	link.stop("bye");
	return { state, problem, frames, described };
}

describe("a relay out of reach", () => {
	afterEach(() => jest.useRealTimers());

	/** A link and what it says of a relay it lost; `reached` settles at the next state of that name. */
	function watched() {
		const notices: string[] = [];
		let wanted: { state: LinkState; resolve: () => void } | undefined;
		const link = new Link(joined().store, {
			hello: () => ({ agentKey: newNonce(), projects: ["web-app"], opened: true }),
			frame: () => {},
			state: state => {
				if (state === wanted?.state) wanted.resolve();
			},
			lost: text => notices.push(text),
			failed: () => {},
		});
		const reached = (state: LinkState) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			wanted = { state, resolve };
			return promise;
		};
		return { link, notices, reached };
	}

	test("is mentioned once, after a minute", async () => {
		const { link, notices, reached } = watched();
		greet = socket => socket.close();
		jest.useFakeTimers();
		const down = reached("down");
		link.start();
		await down;
		jest.advanceTimersByTime(59_000);
		expect(notices).toEqual([]);
		jest.advanceTimersByTime(2_000);
		jest.advanceTimersByTime(600_000);
		expect(notices).toEqual([`omp-mesh: the relay at 127.0.0.1:${server.port} has been out of reach for a minute. omp keeps trying; until it is back, nothing is sent from here or arrives.`]);
		link.stop("bye");
	});

	test("is not mentioned when it is back within the minute", async () => {
		const { link, notices, reached } = watched();
		greet = socket => socket.close();
		answer = socket => say(socket, { t: "welcome", address: "alice@web-app.1", member: "alice", joined: ["web-app"], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched: true });
		jest.useFakeTimers();
		const down = reached("down");
		link.start();
		await down;
		greet = undefined;
		const up = reached("up");
		jest.advanceTimersByTime(1_000);
		await up;
		jest.advanceTimersByTime(120_000);
		expect(notices).toEqual([]);
		link.stop("bye");
	});

	test("is not what a suspended person is told: they are, omp goes on trying, and is let in once that is lifted", async () => {
		const { link, notices, reached } = watched();
		answer = refuse({ code: "suspended" }, CLOSE.suspended);
		jest.useFakeTimers();
		const suspended = reached("suspended");
		link.start();
		await suspended;
		expect(link.problem).toBe(`you are suspended on the relay at 127.0.0.1:${server.port}. Ask whoever runs it; omp connects by itself once that is lifted`);
		answer = socket => say(socket, { t: "welcome", address: "alice@web-app.1", member: "alice", joined: ["web-app"], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched: true });
		const up = reached("up");
		jest.advanceTimersByTime(1_000);
		await up;
		jest.advanceTimersByTime(120_000);
		expect([notices, link.problem]).toEqual([[], undefined]);
		link.stop("bye");
	});
});

describe("joining", () => {
	test("an impostor at the relay's address gets neither the secret nor a key, and the person is not even asked", async () => {
		proves = generateKey();
		let asked = false;
		const attempt = join(root, code(), "laptop", async () => {
			asked = true;
			return true;
		});
		await expect(attempt).rejects.toThrow("could not prove that it is the one the code is for: the code was changed on the way, or the relay has another key now. Get a new code");
		expect(heard.map(frame => frame.t)).toEqual(["hi"]);
		expect(asked).toBe(false);
	});

	test("declining sends nothing and leaves nothing behind", async () => {
		const shown: string[][] = [];
		expect(
			await join(root, code(), "laptop", async owners => {
				shown.push(owners);
				return false;
			}),
		).toBeUndefined();
		expect(shown).toEqual([OWNERS]);
		expect(heard.map(frame => frame.t)).toEqual(["hi"]);
		expect(readdirSync(root)).toEqual([]);
	});

	test("a lost answer is retried with the same key, which the relay takes for the same machine", async () => {
		const same = code();
		for (let n = 0; n < 2; n++) await expect(enroll(same)).rejects.toThrow("Paste the same code again");
		const keys = heard.flatMap(frame => (frame.t === "enroll" ? [frame.key] : []));
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1]);
	});

	test("an address nothing answers at says what to check", async () => {
		const gone = code();
		await server.stop(true);
		await expect(enroll(gone)).rejects.toThrow("is not reachable. Check that it runs and that this machine can reach it");
	});

	test("something that is no relay is named as that", async () => {
		greet = socket => void socket.send("<html>");
		await expect(enroll()).rejects.toThrow("is not an omp-mesh relay. Check the address");
	});

	test.each([
		[PROTO + 1, "the plugin on this machine is too old. Update it: omp plugin marketplace update omp-mesh"],
		[undefined, "Update the older of the two"],
	])("a relay of another version (%p) says which side to update", async (proto, words) => {
		greet = refuse({ code: "unsupported", proto }, CLOSE.version);
		await expect(enroll()).rejects.toThrow(words);
	});

	test("a relay that hangs up or stays silent is told apart from one that refuses", async () => {
		greet = socket => socket.close();
		await expect(enroll()).rejects.toThrow("closed the connection. Try again");
		jest.useFakeTimers();
		try {
			const asked = Promise.withResolvers<void>();
			greet = () => asked.resolve();
			// Not `expect().rejects`, which Bun waits out before the clock could be moved.
			const attempt = enroll().then(() => "joined", String);
			await asked.promise;
			jest.advanceTimersByTime(10_000);
			expect(await attempt).toContain("did not answer. Check that it runs");
		} finally {
			jest.useRealTimers();
		}
	});

	test.each([
		["unauthorized", "used before, is older than ten minutes, or was not copied whole"],
		["code_reused", "already been used on another machine. As a precaution the relay removed that machine"],
		["removed", "this machine was removed from the relay. Get a new code"],
		["forbidden", "as many machines on this relay as it allows"],
	] as const)("a code the relay turns down with %s says why and what next", async (error, words) => {
		answer = refuse({ code: error }, CLOSE.unauthorized);
		await expect(enroll()).rejects.toThrow(words);
		expect(readdirSync(root)).toEqual([]);
	});

	test("a code the relay knows to be closed is refused before the person is asked", async () => {
		greet = refuse({ code: "unauthorized" }, CLOSE.unauthorized);
		let asked = false;
		const attempt = join(root, code(), "laptop", async () => {
			asked = true;
			return true;
		});
		await expect(attempt).rejects.toThrow("is older than ten minutes, or was not copied whole. Get a new code");
		expect(asked).toBe(false);
		expect(heard.map(frame => frame.t)).toEqual(["hi"]);
	});

	test("a person the relay keeps out is told that, and not that the code is wrong", async () => {
		greet = refuse({ code: "suspended" }, CLOSE.suspended);
		await expect(enroll()).rejects.toThrow("you are suspended on the relay at");
		greet = refuse({ code: "unavailable" }, CLOSE.failed);
		await expect(enroll()).rejects.toThrow("answers, but cannot let you in at the moment");
	});

	test("too many wrong codes says how long to wait, and keeps the key for that try", async () => {
		const same = code();
		answer = refuse({ code: "rate_limited", retry_after_ms: 5 * 60_000 }, CLOSE.unauthorized);
		await expect(enroll(same)).rejects.toThrow("Wait 5 min");
		await expect(enroll(same)).rejects.toThrow("Wait 5 min");
		const keys = heard.flatMap(frame => (frame.t === "enroll" ? [frame.key] : []));
		expect(keys[0]).toBe(keys[1]);
	});

	test("says how many other machines the person has there", async () => {
		answer = socket => {
			say(socket, { t: "enrolled", device: Bun.randomUUIDv7(), member: "alice", name: "laptop-2", others: 1 });
			socket.close(1000);
		};
		const result = await enroll();
		expect(result?.others).toBe(1);
		expect(result?.store.settings.deviceName).toBe("laptop-2");
	});

	test.skipIf(!Bun.which("openssl"))("an untrusted certificate is named, with the way to trust its authority", async () => {
		const [cert, key] = [path(root, "cert.pem"), path(root, "key.pem")];
		const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
		expect(made.success).toBe(true);
		await server.stop(true);
		server = serve({ cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") });
		const url = `wss://127.0.0.1:${server.port}`;
		await expect(enroll({ ...code(), url })).rejects.toThrow("is not trusted (DEPTH_ZERO_SELF_SIGNED_CERT). Give the relay one from a public authority, or start omp with NODE_EXTRA_CA_CERTS");
		const link = await refused(joined(url).store);
		expect(link.state).toBe("untrusted");
		expect(link.problem).toContain("NODE_EXTRA_CA_CERTS");
	});
});

describe("a machine that joined", () => {
	test("says nothing about itself to an impostor either", async () => {
		proves = generateKey();
		const link = await refused(joined().store);
		expect(link.state).toBe("down");
		expect(link.problem).toContain("could not prove that it is the one this machine joined");
		expect(link.described).toBe(false);
		expect(heard.every(frame => frame.t === "hi")).toBe(true);
	});

	test.each([
		["code_reused", "the code it joined with was used a second time, on another machine"],
		["removed", "removed from the relay (by /mesh leave, or by whoever runs it)"],
		["unauthorized", "the relay does not know this machine"],
	] as const)("is told why it is not let in any more: %s", async (error, words) => {
		const close = error === "unauthorized" ? CLOSE.unauthorized : CLOSE.revoked;
		answer = refuse({ code: error }, close);
		const link = await refused(joined().store);
		expect(link.state).toBe("revoked");
		expect(link.problem).toContain(words);
		expect(link.problem).toContain("/mesh connect <code>");
		expect(link.frames).toEqual([]);
	});

	test("is not renamed by a second welcome, and says so about what it cannot read", async () => {
		const welcome = (address: string): RelayFrame => ({ t: "welcome", address, member: "alice", joined: [], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched: true });
		answer = socket => {
			say(socket, welcome("alice@laptop.1"));
			say(socket, welcome("alice@elsewhere.1"));
			socket.send("{}");
			say(socket, { t: "pong" });
		};
		const failures: string[] = [];
		const addresses: string[] = [];
		const done = Promise.withResolvers<void>();
		const link = new Link(joined().store, {
			hello: () => ({ agentKey: newNonce(), projects: [], opened: true }),
			frame: frame => {
				if (frame.t === "welcome") addresses.push(frame.address);
				if (frame.t === "pong") done.resolve();
			},
			state: () => {},
			lost: () => {},
			failed: error => failures.push(String(error)),
		});
		link.start();
		await done.promise;
		link.stop("bye");
		expect(addresses).toEqual(["alice@laptop.1"]);
		expect(failures).toEqual([expect.stringContaining("rename"), expect.stringContaining("cannot read")]);
	});

	test("is told that the relay answers when it only cannot let anyone in", async () => {
		answer = refuse({ code: "unavailable" }, CLOSE.failed);
		expect(await refused(joined().store)).toMatchObject({ state: "down", problem: expect.stringContaining("answers, but cannot let you in at the moment"), frames: [] });
	});

	test("is told which side is too old", async () => {
		greet = refuse({ code: "unsupported", proto: PROTO + 1 }, CLOSE.version);
		const link = await refused(joined().store);
		expect(link.state).toBe("version");
		expect(link.problem).toContain("the plugin on this machine is too old");
	});

	test("leaving tells the relay under this device's key, and counts a machine already removed as gone", async () => {
		const { store, key } = joined();
		let signed = false;
		answer = (socket, frame, nonces) => {
			if (frame.t !== "leave") return socket.close();
			signed = verifyStatement(key.publicKey, ["leave", real.publicKey, nonces.client, nonces.relay, frame.device], frame.sig);
			say(socket, { t: "left" });
			socket.close(1000);
		};
		expect(await leaveRelay(store)).toBe(true);
		expect(signed).toBe(true);
		answer = refuse({ code: "removed" }, CLOSE.revoked);
		expect(await leaveRelay(store)).toBe(false);
		answer = socket => socket.close();
		await expect(leaveRelay(store)).rejects.toThrow("did not confirm");
	});
});
