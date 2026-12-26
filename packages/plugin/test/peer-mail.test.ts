import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_SKEW_MS, generateKey, HOUR, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS } from "@omp-mesh/protocol";
import { peerContacts, PeerWakeBudget } from "../src/peer-mail";

async function encryptionKey(): Promise<string> {
	const { publicKey } = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
	return Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
}

const bob = { project: "web-app", member: "bob", key: generateKey().publicKey, encryptionKey: await encryptionKey() };
const carol = { project: "web-app", member: "carol", key: generateKey().publicKey, encryptionKey: await encryptionKey() };

describe("peer contacts", () => {
	test("a member's pins are scoped separately to each project", () => {
		const upstream = { ...bob, project: "api", key: generateKey().publicKey };
		expect(peerContacts([bob, upstream, carol], "alice")).toEqual([bob, upstream, carol]);
	});

	test("duplicate identities never choose their key by order or override other pins", () => {
		const conflict = { ...bob, key: generateKey().publicKey };
		expect(peerContacts([bob, carol, conflict, bob], "alice")).toEqual([carol]);
	});

	test("absent or malformed settings give no authority", () => {
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const nonCanonical = bob.key.slice(0, -1) + alphabet[alphabet.indexOf(bob.key.slice(-1)) + 1];
		for (const entry of [
			null,
			{ ...bob, project: "web.app" },
			{ ...bob, member: "anyone" },
			{ ...bob, member: "alice" },
			{ ...bob, key: `${bob.key}=` },
			{ ...bob, key: bob.key.slice(1) },
			{ ...bob, key: nonCanonical },
			{ ...bob, encryptionKey: undefined },
			{ ...bob, encryptionKey: bob.key },
		]) expect(peerContacts([carol, entry], "alice")).toEqual([]);
		expect(peerContacts(undefined, "alice")).toEqual([]);
		expect(peerContacts(bob, "alice")).toEqual([]);
	});
});

describe("peer wake budget", () => {
	let dir: string;
	let handles: PeerWakeBudget[];
	// Straddle fixed-minute and fixed-hour boundaries without expiring a rolling window.
	const now = 500_000 * HOUR - 1;
	const id = () => Bun.randomUUIDv7();

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mesh-peer-wakes-"));
		handles = [];
	});
	afterEach(() => {
		for (const handle of handles) handle.close();
		rmSync(dir, { recursive: true, force: true });
	});
	function open(): PeerWakeBudget {
		const budget = new PeerWakeBudget(dir);
		handles.push(budget);
		return budget;
	}

	test("live handles and a restart share the sender's rolling allowance", () => {
		const first = open();
		const second = open();
		for (let n = 0; n < RUNS_PER_SENDER; n++) expect((n % 2 ? first : second).reserve("bob", id(), now)).toBe(true);
		first.close();
		second.close();
		const restarted = open();
		const waiting = id();
		expect(restarted.reserve("bob", waiting, now + 1)).toBe(false);
		expect(restarted.reserve("carol", id(), now + 1)).toBe(true);
		expect(restarted.reserve("bob", waiting, now + RUNS_PER_SENDER_WINDOW_MS - 1)).toBe(false);
		expect(restarted.reserve("bob", waiting, now + RUNS_PER_SENDER_WINDOW_MS)).toBe(true);
	});

	test("different senders jointly spend the recipient's rolling allowance", () => {
		const budget = open();
		expect(budget.reserve("bob", id(), now)).toBe(true);
		for (let n = 1; n < RUNS_TOTAL; n++) expect(budget.reserve(`peer-${n}`, id(), now + 1)).toBe(true);
		const waiting = id();
		expect(budget.reserve("carol", waiting, now + RUNS_TOTAL_WINDOW_MS - 1)).toBe(false);
		expect(budget.reserve("carol", waiting, now + RUNS_TOTAL_WINDOW_MS)).toBe(true);
		expect(budget.reserve("dan", id(), now + RUNS_TOTAL_WINDOW_MS)).toBe(false);
	});

	test("a repeated delivery neither wakes again nor spends a second slot", () => {
		const first = open();
		const delivered = id();
		expect(first.reserve("bob", delivered, now)).toBe(true);
		first.close();
		const restarted = open();
		expect(restarted.reserve("bob", delivered, now)).toBe(false);
		for (let n = 1; n < RUNS_PER_SENDER; n++) expect(restarted.reserve("bob", id(), now)).toBe(true);
		expect(restarted.reserve("bob", id(), now)).toBe(false);
		expect(restarted.reserve("bob", delivered, now + CLOCK_SKEW_MS)).toBe(false);
		expect(restarted.reserve("bob", id(), now + CLOCK_SKEW_MS)).toBe(true);
	});

	test("a backwards clock after restart cannot admit a new delivery", () => {
		const first = open();
		expect(first.reserve("bob", id(), now)).toBe(true);
		first.close();
		const restarted = open();
		const delivery = id();
		expect(restarted.reserve("bob", delivery, Number.NaN)).toBe(false);
		expect(restarted.reserve("bob", delivery, now - 1)).toBe(false);
		expect(restarted.reserve("bob", delivery, now)).toBe(true);
	});

	test("an unavailable store grants no wake authority", () => {
		const budget = new PeerWakeBudget(join(dir, "missing"));
		try {
			expect(budget.reserve("bob", id(), now)).toBe(false);
		} finally {
			budget.close();
		}
	});
});
