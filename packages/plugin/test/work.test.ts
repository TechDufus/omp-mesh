/** Who is at work on what: when two conversations meet, and how often either hears of it. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { HOUR, MAX_WORK_PATHS, type WorkItem } from "@omp-mesh/protocol";
import { MAX_CLAIMS, type Other, overlap, Work } from "../src/work";

const REPO = "github.com/acme/web-app";
const LAPTOP = "alice@laptop.1";
let work: Work;

beforeEach(() => {
	setSystemTime(new Date("2027-01-04T09:00:00Z"));
	work = new Work();
});
afterEach(() => void setSystemTime());

const item = (change: Partial<WorkItem> = {}): WorkItem => ({ repo: REPO, claimed: false, since_s: 60, paths: ["src/api.ts"], ...change });
const other = (...items: WorkItem[]): Other => ({ address: LAPTOP, work: items, idle_s: 5 });
const addresses = (met: { address: string }[] | undefined) => met?.map(({ address }) => address);

test("two paths meet when one is the other, holds it, or is the whole repository", () => {
	for (const [a, b] of [["src/a.ts", "src/a.ts"], ["src", "src/a.ts"], [".", "src/a.ts"], ["src/api", "src"]]) expect([overlap(a, b), overlap(b, a)]).toEqual([true, true]);
	for (const [a, b] of [["src/a.ts", "src/b.ts"], ["src", "src2/a.ts"], ["src/api", "src/api.ts"]]) expect([overlap(a, b), overlap(b, a)]).toEqual([false, false]);
});

describe("changing a file", () => {
	test("names who else changed or claimed it, once a run, and says nothing about other files or repositories", () => {
		work.learn([other(item(), item({ claimed: true, paths: ["docs"] }))], undefined);
		expect(work.changing(REPO, "src/other.ts", "/a")).toEqual([]);
		expect(work.changing("github.com/acme/api", "src/api.ts", "/a")).toEqual([]);
		expect(addresses(work.changing(REPO, "src/api.ts", "/a"))).toEqual([LAPTOP]);
		expect(work.changing(REPO, "docs/index.md", "/a")).toEqual([]);
		work.runStarted();
		expect(work.changing(REPO, "docs/index.md", "/a")).toEqual([{ address: LAPTOP, item: item({ claimed: true, paths: ["docs"] }), idle_s: 5 }]);
	});

	test("is shown without a claim, the latest first, until it is long ago or its checkout is gone", () => {
		for (let n = 0; n <= MAX_WORK_PATHS; n++) work.changing(REPO, `src/${n}.ts`, "/a");
		setSystemTime(Date.now() + 2 * HOUR);
		work.changing(REPO, "src/0.ts", "/b");
		const [files, ...more] = work.items();
		expect([files.claimed, files.since_s, files.paths.length, files.paths[0], more]).toEqual([false, 0, MAX_WORK_PATHS, "src/0.ts", []]);
		work.forget(root => root === "/a");
		expect(work.items()).toEqual([item({ since_s: 0, paths: ["src/0.ts"] })]);
		setSystemTime(Date.now() + 5 * HOUR);
		work.forget(() => false);
		expect(work.items()).toEqual([]);
	});

	test("asks for a claim only before the first change, where somebody else is at work and nothing is claimed", () => {
		expect(work.unannounced(REPO)).toBe(false);
		work.learn([other(item())], undefined);
		expect(work.unannounced(REPO)).toBe(true);
		work.changing(REPO, "src/x.ts", "/a");
		expect(work.unannounced(REPO)).toBe(false);
	});
});

describe("a claim", () => {
	test("says who else is at work on the same, whether by issue or by path", () => {
		work.learn([other(item({ claimed: true, issue: 12, paths: [] }), item())], undefined);
		expect(addresses(work.claim({ repo: REPO, issue: 12, paths: [] }))).toEqual([LAPTOP]);
		expect(addresses(work.claim({ repo: REPO, paths: ["src"] }))).toEqual([LAPTOP]);
		expect(work.claim({ repo: REPO, issue: 13, paths: ["docs"] })).toEqual([]);
		for (let n = work.claims.length; n < MAX_CLAIMS; n++) work.claim({ repo: REPO, paths: [`more/${n}`] });
		expect(work.claim({ repo: REPO, paths: ["one/too/many"] })).toBeUndefined();
	});

	test("of somebody else is told once when it meets work here, also when both claim at the same moment", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		const theirs = other(item({ claimed: true }));
		expect(addresses(work.learn([theirs], undefined))).toEqual([LAPTOP]);
		expect(work.learn([{ ...theirs, work: [item({ claimed: true, since_s: 900 })] }], undefined)).toEqual([]);
		// Given up, and made again.
		work.learn([other()], undefined);
		expect(addresses(work.learn([theirs], undefined))).toEqual([LAPTOP]);
	});

	test("of the issue this conversation is seen on is told, a mere change of theirs is not", () => {
		const issue = { repo: REPO, number: 7 };
		expect(work.learn([other(item())], issue)).toEqual([]);
		expect(addresses(work.learn([other(item({ claimed: true, issue: 7, paths: [] }))], issue))).toEqual([LAPTOP]);
	});

	test("names on its release who worked on the same meanwhile, though they are done by then", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		work.claim({ repo: REPO, issue: 3, paths: [] });
		work.learn([other(item())], undefined);
		work.learn([other()], undefined);
		expect(work.release({ repo: REPO, issue: 3, paths: [] }).ran).toEqual([]);
		const { released, ran } = work.release();
		expect([released.map(({ paths }) => paths), ran, work.claims]).toEqual([[["src"]], [LAPTOP], []]);
	});

	test("comes back as it was, with its age", () => {
		work.claim({ repo: REPO, issue: 3, paths: ["src"] });
		const kept = JSON.parse(JSON.stringify(work.claims));
		setSystemTime(Date.now() + HOUR);
		const resumed = new Work();
		resumed.restore(kept);
		expect(resumed.items()).toEqual([item({ claimed: true, issue: 3, paths: ["src"], since_s: 3600 })]);
	});
});
