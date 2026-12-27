import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_SKEW_MS, HOUR, RUNS_PER_SENDER, RUNS_PER_SENDER_WINDOW_MS, RUNS_TOTAL, RUNS_TOTAL_WINDOW_MS } from "@omp-mesh/protocol";
import { PeerWakeBudget } from "../src/peer-mail";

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
