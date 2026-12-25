/** Who is at work on what: when two conversations meet, and how often either hears of it. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { HOUR, MAX_WORK, MAX_WORK_PATHS, MINUTE, type WorkItem } from "@omp-mesh/protocol";
import { MAX_CLAIMS, type Other, overlap, Work } from "../src/work";

const REPO = "github.com/acme/web-app";
const API = "github.com/acme/api";
const LAPTOP = "alice@laptop.1";
/** Its address comes after the laptop's: at the same moment it is the laptop that goes on. */
const TOWER = "alice@tower.1";
let work: Work;

beforeEach(() => {
	setSystemTime(new Date("2027-01-04T09:00:00Z"));
	work = new Work();
});
afterEach(() => void setSystemTime());

const later = (ms: number) => setSystemTime(Date.now() + ms);
const item = (change: Partial<WorkItem> = {}): WorkItem => ({ repo: REPO, claimed: false, since_s: 60, paths: ["src/api.ts"], ...change });
const other = (...items: WorkItem[]): Other => ({ address: LAPTOP, work: items, idle_s: 5 });
const addresses = (met: { address: string }[] | undefined) => met?.map(({ address }) => address);
const pathsOf = (met: { item: WorkItem }[]) => met.map(({ item }) => item.paths);
/** Who else is at work on a file that was changed, by what of theirs it meets. */
const noted = (path: string, repo = REPO) => pathsOf(work.note(repo, path, true).met);

test("two paths meet when one is the other, holds it, or is the whole repository", () => {
	for (const [a, b] of [["src/a.ts", "src/a.ts"], ["src", "src/a.ts"], [".", "src/a.ts"], ["src/api", "src"]]) expect([overlap(a, b), overlap(b, a)]).toEqual([true, true]);
	for (const [a, b] of [["src/a.ts", "src/b.ts"], ["src", "src2/a.ts"], ["src/api", "src/api.ts"]]) expect([overlap(a, b), overlap(b, a)]).toEqual([false, false]);
});

describe("the note beside a change", () => {
	test("names who else changed or claimed the file, once a run for each file and claimed folder", () => {
		work.learn([other(item({ paths: ["src/api.ts", "src/app.ts"] }), item({ claimed: true, issue: 12, paths: ["docs", "README.md"] }))], undefined);
		for (const run of ["first", "second"]) {
			expect([run, noted("src/other.ts"), noted("src/api.ts", API)]).toEqual([run, [], []]);
			expect([noted("src/api.ts"), noted("src/app.ts"), noted("README.md")]).toEqual([[["src/api.ts"]], [["src/app.ts"]], [["README.md"]]]);
			expect(work.note(REPO, "docs/index.md", true).met).toEqual([{ address: LAPTOP, item: item({ claimed: true, issue: 12, paths: ["docs"] }), idle_s: 5 }]);
			for (const again of ["src/api.ts", "src/app.ts", "docs/index.md", "docs/more.md", "README.md"]) expect(noted(again)).toEqual([]);
			work.runStarted();
		}
	});

	test("names a file they changed in a folder that they were said to have claimed", () => {
		work.learn([other(item(), item({ claimed: true, paths: ["src"] }))], undefined);
		expect([noted("src/new.ts"), noted("src/api.ts")]).toEqual([[["src"]], [["src/api.ts"]]]);
		work.runStarted();
		expect([noted("src/api.ts"), noted("src/new.ts")]).toEqual([[["src"], ["src/api.ts"]], []]);
	});

	test("makes the claim it named no news afterwards", () => {
		const theirs = other(item({ claimed: true, paths: ["src"] }));
		work.learn([theirs], undefined);
		work.note(REPO, "src/api.ts", true);
		work.changed(REPO, "src/api.ts", "/a");
		expect(work.learn([theirs], undefined)).toEqual([]);
	});

	test("does not tell to ask about a claim that came after the file was first changed here, only about other files in it", () => {
		work.changed(REPO, "src/api.ts", "/a");
		later(MINUTE);
		const theirs = other(item({ claimed: true, since_s: 10, paths: ["src"] }));
		expect(work.learn([theirs], undefined, TOWER)[0].later).toBe(true);
		expect([noted("src/api.ts"), noted("src/new.ts")]).toEqual([[], [["src"]]]);
	});

	test("says once that one can claim, to the main agent, where somebody else is at work and nothing is claimed", () => {
		const hint = (main = true, repo = REPO) => work.note(repo, "src/x.ts", main).hint;
		work.learn([other(item({ repo: API }))], undefined);
		expect(hint()).toBe(false);
		// Somebody else may come when this conversation has long been at work.
		work.changed(REPO, "src/x.ts", "/a");
		work.learn([other(item(), item({ repo: API }))], undefined);
		work.claim({ repo: API, paths: ["docs"] });
		expect([hint(false), hint(true, API), hint(), hint()]).toEqual([false, false, true, false]);
		work.runStarted();
		expect(hint()).toBe(false);
	});
});

describe("a changed file", () => {
	test("is shown without a claim, the latest first, until it is long ago or its checkout is gone", () => {
		for (let n = 0; n <= MAX_WORK_PATHS + 1; n++) work.changed(REPO, `src/${n}.ts`, "/a");
		later(2 * HOUR);
		work.changed(REPO, "src/0.ts", "/b");
		work.changed(REPO, "src/3.ts", "/b");
		later(MINUTE);
		work.changed(REPO, "src/0.ts", "/b");
		expect(work.items()[0]).toEqual(item({ since_s: 0, paths: ["src/0.ts", "src/3.ts"] }));
		work.forget(root => root === "/b");
		expect(work.items()[0].paths[0]).toBe(`src/${MAX_WORK_PATHS + 1}.ts`);
		work.changed(REPO, "src/0.ts", "/b");
		const [last, before, ...more] = work.items();
		expect([last, before.since_s, before.paths.length, before.paths[0]]).toEqual([item({ since_s: 0, paths: ["src/0.ts"] }), 7260, MAX_WORK_PATHS, `src/${MAX_WORK_PATHS + 1}.ts`]);
		// Whoever claims one that is not told hears of nobody.
		expect(more).toEqual([item({ since_s: 7260, paths: ["src/1.ts"] })]);
		work.forget(root => root === "/a");
		expect(work.items()).toEqual([item({ since_s: 0, paths: ["src/0.ts"] })]);
		later(5 * HOUR);
		work.forget(() => false);
		expect(work.items()).toEqual([]);
	});

	test("has a time that is about its own, however much else was changed since", () => {
		for (let minute = 0; minute < 4 * 60; minute++) {
			work.changed(REPO, `src/${minute}.ts`, "/a");
			later(MINUTE);
		}
		const items = work.items();
		expect(items.flatMap(({ paths }) => paths)).toHaveLength(4 * 60);
		for (const { since_s, paths } of items) {
			for (const path of paths) {
				const age = (4 * 60 - Number(/\d+/.exec(path)?.[0])) * 60;
				expect(age).toBeGreaterThanOrEqual(since_s);
				expect(age).toBeLessThanOrEqual(2 * since_s + 600);
			}
		}
	});

	test("in two checkouts is told once, and stays when one of them is gone", () => {
		for (const root of ["/a", "/b"]) work.changed(REPO, "src/api.ts", root);
		expect([work.items(), work.roots(REPO), work.roots(API)]).toEqual([[item({ since_s: 0 })], ["/a", "/b"], []]);
		work.forget(root => root === "/b");
		expect([work.items(), work.roots(REPO)]).toEqual([[item({ since_s: 0 })], ["/a"]]);
	});

	test("is left out first when a status cannot hold it all, by size and by number", () => {
		const long = (n: number) => `${"d".repeat(190)}/${n}`;
		for (let n = 0; n < MAX_WORK_PATHS; n++) work.changed(REPO, long(5000 + n), "/a");
		for (let n = 0; n < MAX_CLAIMS; n++) work.claim({ repo: REPO, paths: Array.from({ length: 20 }, (_, i) => long(n * 100 + i)) });
		const items = work.items();
		expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThan(17 * 1024);
		expect([items[0].claimed, items[0].paths.length, items.some(({ claimed }) => !claimed)]).toEqual([true, 20, false]);

		work = new Work();
		for (let n = 0; n < MAX_WORK; n++) work.changed(`github.com/acme/${n}`, "a.ts", `/${n}`);
		work.claim({ repo: REPO, issue: 1, paths: [] });
		expect(work.items().map(({ repo }) => repo)).toEqual([REPO, ...Array.from({ length: MAX_WORK - 1 }, (_, n) => `github.com/acme/${MAX_WORK - 1 - n}`)]);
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
		// The same again, as after a compaction, takes no more room, and is no younger for it.
		later(HOUR);
		expect(work.fits([{ repo: REPO, issue: 12, paths: [] }])).toBe(true);
		work.claim({ repo: REPO, issue: 12, paths: [] });
		expect([work.claims.length, work.items().map(({ since_s }) => since_s)]).toEqual([MAX_CLAIMS, Array(MAX_CLAIMS).fill(3600)]);
	});

	test("is told of what meets it and nothing else, a change as well as a claim, which is no news afterwards", () => {
		const theirs = other(item({ paths: ["docs/a.md", "src/api.ts"] }), item({ since_s: 900, paths: ["docs/b.md"] }), item({ claimed: true, issue: 12, paths: ["docs", "lib"] }));
		work.learn([theirs], undefined);
		expect(work.claim({ repo: REPO, paths: ["docs/a.md"] }).map(({ item }) => item)).toEqual([item({ claimed: true, issue: 12, paths: ["docs"] }), item({ paths: ["docs/a.md"] })]);
		expect(work.claim({ repo: REPO, issue: 12, paths: [] }).map(({ item }) => item)).toEqual([item({ claimed: true, issue: 12, paths: [] })]);
		expect(work.learn([theirs], undefined)).toEqual([]);
	});

	test("of an issue is released by its number, with the paths beside it: in any repository, or in the one that is named", () => {
		for (const repo of [REPO, API]) work.claim({ repo, issue: 12, paths: ["src"] });
		expect(work.release({ repo: API, issue: 12, paths: [] }).released.map(({ repo, paths }) => [repo, paths])).toEqual([[API, ["src"]]]);
		expect(work.release({ repo: API, paths: ["src"] }).released).toEqual([]);
		expect(work.release({ issue: 12, paths: [] }).released.map(({ repo }) => repo)).toEqual([REPO]);
		expect(work.claims).toEqual([]);
	});

	test("of several paths keeps those that a release does not name, the issue it is for and its time", () => {
		work.claim({ repo: REPO, paths: ["src", "docs"] });
		work.claim({ repo: REPO, issue: 3, paths: ["lib"] });
		later(HOUR);
		work.learn([other(item())], undefined);
		const left = () => work.items().map(({ issue, paths, since_s }) => [issue, paths, since_s]);
		const docs = work.release({ repo: REPO, paths: ["docs"] });
		expect([docs.released.map(({ paths }) => paths), docs.ran, left()]).toEqual([[["docs"]], [], [[undefined, ["src"], 3600], [3, ["lib"], 3600]]]);
		expect(work.release({ repo: REPO, paths: ["src", "lib"] }).ran).toEqual([LAPTOP]);
		expect(left()).toEqual([[3, [], 3600]]);
		expect(work.release({ repo: REPO, paths: ["src"] }).released).toEqual([]);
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

	test("of somebody else is no news again when they release a part of it, and is when another part of it meets work here", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		const theirs = (...paths: string[]) => [other(item({ claimed: true, issue: 12, paths }))];
		expect(pathsOf(work.learn(theirs("src/api.ts", "docs", "lib"), undefined))).toEqual([["src/api.ts"]]);
		expect(work.learn(theirs("src/api.ts", "docs"), undefined)).toEqual([]);
		work.claim({ repo: REPO, paths: ["tests"] });
		expect(pathsOf(work.learn(theirs("src/api.ts", "tests/api.ts"), undefined))).toEqual([["src/api.ts", "tests/api.ts"]]);
	});

	test("is the later one's to ask about, and both see it the same way, at the same moment too", () => {
		/** What each side makes of the other, when the tower claimed this many seconds before the laptop. */
		const sides = (ahead: number) => {
			const [tower, laptop] = [new Work(), new Work()];
			tower.claim({ repo: REPO, paths: ["src"] });
			later(ahead * 1000);
			laptop.claim({ repo: REPO, paths: ["src"] });
			const seen = (address: string, one: Work): Other => ({ address, work: one.items() });
			return [tower.learn([seen(LAPTOP, laptop)], undefined, TOWER)[0].later, laptop.learn([seen(TOWER, tower)], undefined, LAPTOP)[0].later];
		};
		expect(sides(60)).toEqual([true, false]);
		for (const ahead of [0, 3]) {
			const [tower, laptop] = sides(ahead);
			expect(tower).toBe(!laptop);
		}
	});

	test("of a file that was changed here before is theirs to ask about, however lately it or another was changed", () => {
		work.changed(REPO, "src/api.ts", "/a");
		later(9 * MINUTE);
		for (const path of ["src/new.ts", "src/api.ts"]) work.changed(REPO, path, "/a");
		later(2000);
		expect(work.learn([other(item({ claimed: true, since_s: 0 }))], undefined, TOWER)[0].later).toBe(true);
		expect(work.learn([other(item({ claimed: true, since_s: 0, paths: ["src/new.ts"] }))], undefined, TOWER)[0].later).toBe(false);
	});

	test("of the issue this conversation is seen on is told, as the later one's to ask about; a mere change of theirs is not", () => {
		const issue = { repo: REPO, number: 7, since: Date.now() };
		later(10 * MINUTE);
		expect(work.learn([other(item())], issue)).toEqual([]);
		for (const [since_s, theirs] of [[60, true], [3600, false]] as const) {
			work = new Work();
			expect(work.learn([other(item({ claimed: true, issue: 7, paths: [], since_s }))], issue, TOWER)).toMatchObject([{ address: LAPTOP, later: theirs }]);
		}
	});

	test("names on its release who worked on the same meanwhile, though they are done by then, and not who did before", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		work.claim({ repo: REPO, issue: 3, paths: [] });
		work.learn([other(item({ since_s: 60 }))], undefined);
		expect(work.release({ repo: REPO, paths: ["src"] }).ran).toEqual([]);
		work.claim({ repo: REPO, paths: ["src"] });
		work.learn([other(item({ since_s: 0 }))], undefined);
		work.learn([other()], undefined);
		expect(work.release({ repo: REPO, issue: 3, paths: [] }).ran).toEqual([]);
		const { released, ran } = work.release();
		expect([released.map(({ paths }) => paths), ran, work.claims]).toEqual([[["src"]], [LAPTOP], []]);
		work.claim({ repo: REPO, paths: ["src"] });
		expect(work.release().ran).toEqual([]);
		// Whoever had claimed it before still had meanwhile.
		work.claim({ repo: REPO, paths: ["src"] });
		work.learn([other(item({ claimed: true, since_s: 900 }))], undefined);
		expect(work.release().ran).toEqual([LAPTOP]);
	});

	test("comes back as it was, with its age, and so do the changed files, for as long as they say something", () => {
		work.claim({ repo: REPO, issue: 3, paths: ["src"] });
		for (const [path, root] of [["a.ts", "/a"], ["b.ts", "/b"], ["a.ts", "/a"]]) work.changed(REPO, path, root);
		const kept = JSON.parse(JSON.stringify([work.claims, work.changes]));
		later(HOUR);
		const resumed = new Work();
		resumed.restore(kept[0], kept[1]);
		expect(resumed.items()).toEqual([item({ claimed: true, issue: 3, paths: ["src"], since_s: 3600 }), item({ since_s: 3600, paths: ["a.ts", "b.ts"] })]);
		resumed.forget(root => root === "/b");
		expect(resumed.items()[1].paths).toEqual(["a.ts"]);
		later(4 * HOUR);
		resumed.forget(() => false);
		expect(resumed.items()).toHaveLength(1);
	});

	test("is theirs to ask about only when it was made in sight of the change or the branch, whichever address comes first", () => {
		const start = Date.now();
		// The minute of the claim: at once, in sight, while nobody saw this conversation, just when it was back, and after that.
		for (const [minute, theirs] of [[0, false], [1, true], [25, false], [30, false], [31, true]] as const) {
			for (const self of [TOWER, "alice@desk.1"]) {
				for (const about of [{ paths: ["src/api.ts"] }, { issue: 7, paths: [] }]) {
					setSystemTime(start);
					work = new Work();
					work.changed(REPO, "src/api.ts", "/a");
					work.unseen(start + 20 * MINUTE, start + 30 * MINUTE);
					later(HOUR);
					const [met] = work.learn([other(item({ claimed: true, since_s: 3600 - 60 * minute, ...about }))], { repo: REPO, number: 7, since: start }, self);
					expect([minute, self, about, met.later]).toEqual([minute, self, about, theirs]);
					if (about.issue === undefined) expect(noted("src/api.ts")).toEqual(theirs ? [] : [["src/api.ts"]]);
				}
			}
		}
	});

	test("made while the relay could not be asked is answered once it can, but for whom its answer named or who claimed it too, which is told anyway", () => {
		const claim = { repo: REPO, paths: ["src/api.ts"] };
		const theirs = other(item(), item({ claimed: true, paths: ["src"] }));
		work.claim(claim, false);
		const resumed = new Work();
		resumed.restore(JSON.parse(JSON.stringify(work.claims)));
		expect(pathsOf(resumed.learn([theirs], undefined))).toEqual([["src"]]);
		expect(resumed.answers()).toEqual([{ address: LAPTOP, item: item(), idle_s: 5 }]);
		expect(resumed.answers()).toEqual([]);
		// Made again when the relay answers: that answer says it.
		work.learn([theirs], undefined);
		expect([work.claim(claim).length, work.answers(), work.claims.length]).toEqual([2, [], 1]);
		const tower: Other = { address: TOWER, work: [item()] };
		expect(addresses(work.claim({ repo: REPO, paths: ["src"] }, false))).toEqual([LAPTOP, LAPTOP]);
		work.learn([theirs, tower], undefined);
		expect(addresses(work.answers())).toEqual([TOWER]);
	});

	test("of two is the older one's to go on with, also when it was made while that one was out of sight", () => {
		work.claim({ repo: REPO, paths: ["src"] });
		work.changed(REPO, "src/api.ts", "/a");
		later(HOUR);
		work.unseen(0, Date.now());
		expect(work.learn([other(item({ claimed: true, since_s: 600 }))], undefined, TOWER)[0].later).toBe(true);
	});
});
