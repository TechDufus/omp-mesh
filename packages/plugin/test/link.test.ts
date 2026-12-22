/** Joining and connecting when whoever answers at the address is not the relay. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import { type ClientFrame, type EnrollCode, generateKey, type KeyPair, newNonce, newSecret, parseClientFrame, signStatement } from "@omp-mesh/protocol";
import { RelayStore } from "../src/config";
import { join, Link, type LinkState } from "../src/link";

const OWNERS = ["github.com/acme"];

let root: string;
let real: KeyPair;
/** The key the server proves; another than `real` makes it an impostor. */
let proves: KeyPair;
let heard: ClientFrame[];
let server: Bun.Server<undefined>;

beforeEach(() => {
	root = mkdtempSync(path(tmpdir(), "mesh-link-"));
	real = proves = generateKey();
	heard = [];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			message(socket, data) {
				const frame = parseClientFrame(String(data));
				heard.push(frame);
				if (frame.t !== "hi") return socket.close();
				const nonce = newNonce();
				// An impostor can claim the real key; what it cannot do is sign with it.
				socket.send(JSON.stringify({ t: "challenge", relay_key: real.publicKey, nonce, owners: OWNERS, sig: signStatement(proves, ["challenge", real.publicKey, frame.nonce, nonce, OWNERS]) }));
			},
		},
	});
});
afterEach(async () => {
	await server.stop(true);
	rmSync(root, { recursive: true, force: true });
});

const code = (): EnrollCode => ({ id: Bun.randomUUIDv7(), secret: newSecret(), relayKey: real.publicKey, url: `ws://127.0.0.1:${server.port}` });

describe("joining", () => {
	test("an impostor at the relay's address gets neither the secret nor a key, and the person is not even asked", async () => {
		proves = generateKey();
		let asked = false;
		const joined = join(root, code(), "laptop", async () => {
			asked = true;
			return true;
		});
		await expect(joined).rejects.toThrow("could not prove");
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
		for (let n = 0; n < 2; n++) await expect(join(root, same, "laptop", async () => true)).rejects.toThrow("Paste the same code again");
		const keys = heard.flatMap(frame => (frame.t === "enroll" ? [frame.key] : []));
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1]);
	});
});

test("a machine that joined says nothing about itself to an impostor either", async () => {
	proves = generateKey();
	const key = generateKey();
	const store = RelayStore.create(
		root,
		{ key: real.publicKey, url: `ws://127.0.0.1:${server.port}`, member: "alice", device: Bun.randomUUIDv7(), deviceName: "laptop", owners: OWNERS, checkouts: {}, trusted: [key.publicKey], minted: {} },
		key,
	);
	const down = Promise.withResolvers<LinkState>();
	let described = false;
	const link = new Link(store, {
		hello: () => {
			described = true;
			return { agentKey: newNonce(), projects: ["web-app"], opened: true };
		},
		frame: () => {},
		state: down.resolve,
		failed: () => {},
	});
	link.start();
	expect(await down.promise).toBe("down");
	link.stop("bye");
	expect(described).toBe(false);
	expect(heard.every(frame => frame.t === "hi")).toBe(true);
});
