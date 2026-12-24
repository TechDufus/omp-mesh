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
	test("names who else changed or claimed it, once a run for each file and claimed folder, and says nothing about other files or repositories", () => {
		work.learn([other(item({ paths: ["src/api.ts", "src/app.ts"] }), item({ claimed: true, issue: 12, paths: ["docs", "README.md"] }))], undefined);
		const met = (path: string) => work.changing(REPO, path, "/a").met;
		expect(met("src/other.ts")).toEqual([]);
		expect(work.changing("github.com/acme/api", "src/api.ts", "/a").met).toEqual([]);
		const docs = [{ address: LAPTOP, item: item({ claimed: true, issue: 12, paths: ["docs"] }), idle_s: 5 }];
		for (const run of [1, 2]) {
			expect([run, met("src/api.ts").map(({ item }) => item.paths)]).toEqual([run, [["src/api.ts"]]]);
			expect(met("src/app.ts").map(({ item }) => item.paths)).toEqual([["src/app.ts"]]);
			expect(met("docs/index.md")).toEqual(docs);
			expect(met("README.md").map(({ item }) => item.paths)).toEqual([["README.md"]]);
			for (const again of ["src/api.ts", "src/app.ts", "docs/index.md", "docs/more.md", "README.md"]) expect(met(again)).toEqual([]);
			work.runStarted();
		}
	});

	test("that failed is not shown as changed, and the next try says again who else is at work on it", () => {
		work.learn([other(item())], undefined);
		work.changing(REPO, "src/api.ts", "/a").undo();
		expect(work.items()).toEqual([]);
		work.changing(REPO, "src/other.ts", "/a");
		setSystemTime(Date.now() + HOUR);
		// One that was changed before stays changed when a later try fails.
		work.changing(REPO, "src/other.ts", "/a").undo();
		expect(work.items()).toEqual([item({ since_s: 3600, paths: ["src/other.ts"] })]);
		const second = work.changing(REPO, "src/api.ts", "/a");
		expect(addresses(second.met)).toEqual([LAPTOP]);
		second.unsaid();
		expect(addresses(work.changing(REPO, "src/api.ts", "/a").met)).toEqual([LAPTOP]);
	});

	test("beside a claim that the note named makes that claim no news afterwards", () => {
		const theirs = other(item({ claimed: true, paths: ["src"] }));
		work.learn([theirs], undefined);
		work.changing(REPO, "src/api.ts", "/a");
		expect(work.learn([theirs], undefined)).toEqual([]);
	});

	test("in very long paths is cut to what a status can hold, claims last", () => {
		const long = (n: number) => `${"d".repeat(190)}/${n}`;
		for (let n = 0; n < MAX_CLAIMS; n++) work.claim({ repo: REPO, paths: Array.from({ length: 20 }, (_, i) => long(n * 100 + i)) });
		for (let n = 0; n < MAX_WORK_PATHS; n++) work.changing(REPO, long(5000 + n), "/a");
		const items = work.items();
		expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThan(17 * 1024);
		expect(items[0].paths).toHaveLength(20);
	});

	test("is shown without a claim, the latest first, until it is long ago or its checkout is gone", () => {
		for (let n = 0; n <= MAX_WORK_PATHS; n++) work.changing(REPO, `src/${n}.ts`, "/a");
		setSystemTime(Date.now() + 2 * HOUR);
		work.changing(REPO, "src/0.ts", "/b");
		const [last, before, ...more] = work.items();
		expect([last, before.since_s, before.paths.length, before.paths[0], more]).toEqual([item({ since_s: 0, paths: ["src/0.ts"] }), 7200, MAX_WORK_PATHS, `src/${MAX_WORK_PATHS}.ts`, []]);
		work.forget(root => root === "/a");
		expect(work.items()).toEqual([item({ since_s: 0, paths: ["src/0.ts"] })]);
		setSystemTime(Date.now() + 5 * HOUR);
		work.forget(() => false);
		expect(work.items()).toEqual([]);
	});

	test("is told with a time that is about its own, however much else was changed since", () => {
		for (let minute = 0; minute < 4 * 60; minute++) {
			work.changing(REPO, `src/${minute}.ts`, "/a");
			setSystemTime(Date.now() + 60_000);
		}
		const items = work.items();
		expect(items).toHaveLength(5);
		for (const { since_s, paths } of items) {
			for (const path of paths) {
				const age = (4 * 60 - Number(/\d+/.exec(path)?.[0])) * 60;
				expect(age).toBeGreaterThanOrEqual(since_s);
				expect(age).toBeLessThanOrEqual(2 * since_s + 600);
			}
		}
	});

	test("in two checkouts is told once, and stays when one of them is gone", () => {
		for (const root of ["/a", "/b"]) work.changing(REPO, "src/api.ts", root);
		expect([work.items(), work.roots(REPO), work.roots("github.com/acme/api")]).toEqual([[item({ since_s: 0 })], ["/a", "/b"], []]);
		work.forget(root => root === "/b");
		expect([work.items(), work.roots(REPO)]).toEqual([[item({ since_s: 0 })], ["/a"]]);
	});

	test("that failed after a later one worked is told with the time of its change before", () => {
		work.changing(REPO, "src/old.ts", "/a");
		setSystemTime(Date.now() + HOUR);
		work.changing(REPO, "src/new.ts", "/a");
		work.changing(REPO, "src/old.ts", "/a").undo();
		expect(work.items()).toEqual([item({ since_s: 0, paths: ["src/new.ts"] }), item({ since_s: 3600, paths: ["src/old.ts"] })]);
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
		expect(work.fits([{ repo: REPO, paths: ["one/too/many"] }])).toBe(false);
		// The same again, as after a compaction, takes no more room.
		expect(work.fits([{ repo: REPO, issue: 12, paths: [] }])).toBe(true);
		work.claim({ repo: REPO, issue: 12, paths: [] });
		expect(work.claims).toHaveLength(MAX_CLAIMS);
	});

	test("is told of what meets it and nothing else, a change as well as a claim", () => {
		const theirs = other(item({ paths: ["docs/a.md", "src/api.ts"] }), item({ since_s: 900, paths: ["docs/b.md"] }), item({ claimed: true, issue: 12, paths: ["docs", "lib"] }));
		work.learn([theirs], undefined);
		expect(work.claim({ repo: REPO, paths: ["docs/a.md"] }).map(({ item }) => item)).toEqual([item({ claimed: true, issue: 12, paths: ["docs"] }), item({ paths: ["docs/a.md"] })]);
		expect(work.claim({ repo: REPO, issue: 12, paths: [] }).map(({ item }) => item)).toEqual([item({ claimed: true, issue: 12, paths: [] })]);
	});

	test("of an issue is released by its number alone, whatever repository it is in, with the paths beside it", () => {
		work.claim({ repo: "github.com/acme/api", issue: 12, paths: ["src"] });
		expect(work.release({ issue: 12, paths: [] }).released.map(({ paths }) => paths)).toEqual([["src"]]);
		expect(work.claims).toEqual([]);
	});

	test("of several paths keeps those that a release does not name, and the issue it is for", () => {
		work.claim({ repo: REPO, paths: ["src", "docs"] });
		work.claim({ repo: REPO, issue: 3, paths: ["lib"] });
		work.learn([other(item())], undefined);
		const left = () => work.claims.map(({ issue, paths }) => [issue, paths]);
		const docs = work.release({ repo: REPO, paths: ["docs"] });
		expect([docs.released.map(({ paths }) => paths), docs.ran, left()]).toEqual([[["docs"]], [], [[undefined, ["src"]], [3, ["lib"]]]]);
		expect(work.release({ repo: REPO, paths: ["src", "lib"] }).ran).toEqual([LAPTOP]);
		expect(left()).toEqual([[3, []]]);
		expect(work.release({ repo: REPO, paths: ["src"] }).released).toEqual([]);
	});

	test("of somebody else is no news again when they release a part of it, and is when another part of it meets work here", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		const theirs = (...paths: string[]) => [other(item({ claimed: true, issue: 12, paths }))];
		expect(work.learn(theirs("src/api.ts", "docs", "lib"), undefined).map(({ item }) => item.paths)).toEqual([["src/api.ts"]]);
		expect(work.learn(theirs("src/api.ts", "docs"), undefined)).toEqual([]);
		work.claim({ repo: REPO, paths: ["tests"] });
		expect(work.learn(theirs("src/api.ts", "tests/api.ts"), undefined).map(({ item }) => item.paths)).toEqual([["src/api.ts", "tests/api.ts"]]);
	});

	test("of somebody else is told once when it meets work here, also when both claim at the same moment", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		const theirs = other(item({ claimed: true }));
		expect(addresses(work.learn([theirs], undefined))).toEqual([LAPTOP]);
		expect(work.learn([{ ...theirs, work: [item({ claimed: true, since_s: 900 })] }], undefined)).toEqual([]);
		// After a restart of the relay the other is first not there, then there with nothing.
		for (const others of [[], [other()]]) work.learn(others, undefined);
		expect(work.learn([theirs], undefined)).toEqual([]);
		// Given up while at work on something else, and made again.
		work.learn([other(item({ paths: ["docs"] }))], undefined);
		expect(addresses(work.learn([theirs], undefined))).toEqual([LAPTOP]);
	});

	test("is the later one's to ask about, and both see it the same way, at the same moment too", () => {
		const DESKTOP = "alice@desktop.1";
		/** What each side makes of the other, when the desktop claimed this many seconds before the laptop. */
		const sides = (ahead: number) => {
			const [desktop, laptop] = [new Work(), new Work()];
			desktop.claim({ repo: REPO, paths: ["src"] });
			setSystemTime(Date.now() + ahead * 1000);
			laptop.claim({ repo: REPO, paths: ["src"] });
			const seen = (address: string, one: Work): Other => ({ address, work: one.items() });
			return [desktop.learn([seen(LAPTOP, laptop)], undefined, DESKTOP)[0].later, laptop.learn([seen(DESKTOP, desktop)], undefined, LAPTOP)[0].later];
		};
		expect(sides(60)).toEqual([true, false]);
		for (const ahead of [0, 3]) {
			const [desktop, laptop] = sides(ahead);
			expect(desktop).toBe(!laptop);
		}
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
