import { describe, expect, test } from "bun:test";
import { checkLinks, hrefFor, type LinkRecord, markdownHref, type RepoView, resolveHref, rewriteLinks } from "../links";
import { slugger } from "../markdown";

const PAGES = ["site/docs/quickstart.md", "site/docs/relay.md", "docs/protocol.md"];
const repo: RepoView = {
	isPage: source => PAGES.includes(source),
	kind: path => (path === "AGENTS.md" || path === "site/public/map.png" ? "file" : path === "packages/relay" ? "dir" : undefined),
};
const SITE = "https://omp-mesh.techdufus.com";
const GITHUB = "https://github.com/TechDufus/omp-mesh";

describe("links of a page", () => {
	const from = "site/docs/quickstart.md";

	test("lead to pages relatively on the site and to their Markdown in the served source", () => {
		const href = "./relay.md#start-it";
		expect(hrefFor("docs/quickstart/", from, resolveHref(from, href, repo))).toBe("../../docs/relay/#start-it");
		expect(markdownHref(from, href, repo, SITE)).toBe(`${SITE}/docs/relay.md#start-it`);
		expect(markdownHref(from, "../../docs/protocol.md", repo, SITE)).toBe(`${SITE}/docs/protocol.md`);
		expect(markdownHref(from, "#here", repo, SITE)).toBe("#here");
	});

	test("lead to GitHub for files of the repository and to the site for public pictures", () => {
		expect(markdownHref(from, "../../AGENTS.md", repo, SITE)).toBe(`${GITHUB}/blob/main/AGENTS.md`);
		expect(markdownHref(from, "../../packages/relay", repo, SITE)).toBe(`${GITHUB}/tree/main/packages/relay`);
		expect(hrefFor("docs/quickstart/", from, resolveHref(from, "../public/map.png", repo))).toBe("../../map.png");
	});

	test("are refused when nothing is there or no heading carries the anchor", () => {
		const record = (href: string): LinkRecord => ({ from, href, target: resolveHref(from, href, repo) });
		const problems = checkLinks([record("./relay.md#nope"), record("./gone.md"), record("../../../x")], new Map([["site/docs/relay.md", new Set(["start-it"])]]));
		expect(problems).toEqual([
			`${from}: ./relay.md#nope: no heading #nope in site/docs/relay.md`,
			`${from}: ./gone.md: site/docs/gone.md does not exist`,
			`${from}: ../../../x: leaves the repository`,
		]);
	});
});

test("rewriting a page's links leaves code and everything else as it was", () => {
	const source = [
		"See [a](./a.md) and `[not](./code.md)` or ``a ` [b](./code.md)``, then [![c](./c.png)](<./d e.md> \"t\").",
		"- a stray ` backtick",
		"- [e](./e_(1).md) `code`",
		"| [f](./f.md) | \\[g](./g.md) |",
		"",
		"```md",
		"[h](./h.md)",
		"````",
		"> ~~~",
		"> [i](./i.md)",
		"> ~~~",
		"[j]: ./j.md",
	].join("\n");
	const seen: string[] = [];
	const result = rewriteLinks(source, href => {
		seen.push(href);
		return `X${href}`;
	});
	expect(seen).toEqual(["./a.md", "./c.png", "./d e.md", "./e_(1).md", "./f.md", "./j.md"]);
	expect(result.replaceAll("X./", "./")).toBe(source);
});

test("headings get the anchors GitHub gives them", () => {
	const slug = slugger();
	expect(["me", "Me", "me.get", "a `take_held` & more", "me"].map(slug)).toEqual(["me", "me-1", "meget", "a-take_held--more", "me-2"]);
});
