import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSite } from "../build";
import { markdownUrl, pageUrl, SITE_URL } from "../config";
import { loadPages } from "../content";
import { LLMS_INTRO, NAV, TASKS } from "../nav";

const root = resolve(import.meta.dir, "../..");
const sources = NAV.flatMap(group => group.items.map(item => item.source));
let out: string;

beforeAll(async () => {
	out = mkdtempSync(join(tmpdir(), "omp-mesh-site-test-"));
	await buildSite({ root, out, siteUrl: SITE_URL });
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

function read(path: string): string {
	return readFileSync(join(out, path), "utf8");
}

/** The ids of an HTML page, and everything it points at. */
function parse(html: string): { ids: Set<string>; links: string[] } {
	const ids = new Set<string>();
	const links: string[] = [];
	let rewriter = new HTMLRewriter().on("[id]", { element: element => void ids.add(element.getAttribute("id")!) });
	for (const attribute of ["href", "src", "data-copy-url"]) {
		rewriter = rewriter.on(`[${attribute}]`, { element: element => void links.push(element.getAttribute(attribute)!) });
	}
	rewriter.transform(html);
	return { ids, links };
}

/** What is wrong with a link written in the file at `path`; nothing for a link that leaves the site. */
function broken(path: string, link: string, baseHref?: string): string | undefined {
	const url = new URL(link, baseHref ?? `${SITE_URL}/${path}`);
	if (url.origin !== new URL(SITE_URL).origin) return;
	let file = decodeURIComponent(url.pathname.slice(1));
	if (file === "" || file.endsWith("/")) file += "index.html";
	if (!existsSync(join(out, file))) return `${path}: ${link}: no ${file}`;
	if (url.hash === "") return;
	// An anchor on a `.md` address names a heading of the page it is the source of.
	const page = file.endsWith(".md") ? `${file.slice(0, -3)}/index.html` : file;
	const id = decodeURIComponent(url.hash.slice(1));
	if (!parse(read(page)).ids.has(id)) return `${path}: ${link}: no #${id} in ${page}`;
}

describe("the built site", () => {
	test("has a page and its Markdown for every entry of the navigation", () => {
		for (const source of sources) {
			expect(existsSync(join(root, source)), source).toBe(true);
			expect(read(`${pageUrl(source)}index.html`)).toContain(`<link rel="alternate" type="text/markdown" href="../../${markdownUrl(source)}"/>`);
		}
	});

	test("lists every Markdown file of site/docs in the navigation, and every page in the overview's table", () => {
		const files = Array.from(new Bun.Glob("site/docs/*.md").scanSync(root)).filter(file => file !== LLMS_INTRO);
		expect(files.filter(file => !sources.includes(file))).toEqual([]);
		expect(TASKS.flatMap(task => task.sources).toSorted()).toEqual(sources.toSorted());
	});

	test("has no internal link or anchor that leads nowhere", () => {
		const problems: (string | undefined)[] = [];
		// The style sheet's pictures and fonts, relative to itself.
		for (const path of new Bun.Glob("assets/*.css").scanSync(out)) {
			for (const [, link] of read(path).matchAll(/url\(["']?(?!data:|#)([^"')]+)/g)) problems.push(broken(path, link!));
		}
		for (const path of new Bun.Glob("**/*.html").scanSync(out)) {
			const html = read(path);
			// The 404 page is served at any address, so its links are relative to its <base>.
			const baseHref = /<base href="([^"]+)"/.exec(html)?.[1];
			for (const link of parse(html).links) problems.push(broken(path, link, baseHref));
		}
		// Plain text names pages by their full address, in links and in the prompts an agent is given.
		for (const path of new Bun.Glob("{**/*.md,*.txt}").scanSync(out)) {
			for (const [address] of read(path).matchAll(new RegExp(`${SITE_URL}[^\\s)<>"'\`\\]]*`, "g"))) {
				problems.push(broken(path, address.replace(/[.,:;]+$/, "")));
			}
		}
		expect(problems.filter(Boolean)).toEqual([]);
	});

	test("serves each page's Markdown as written, except where links point", () => {
		// A link's destination, after `](`: all that may differ between the source and what is served.
		const unlinked = (markdown: string) => markdown.replace(/\]\([^)\s]*/g, "](");
		for (const source of [...sources]) {
			const served = read(markdownUrl(source));
			expect(unlinked(served), source).toBe(unlinked(readFileSync(join(root, source), "utf8")));
			const relative: string[] = [];
			const collect = (children: string, { href, src }: { href?: string; src?: string }) => {
				const to = href ?? src!;
				if (!/^(?:#|[a-z][a-z0-9+.-]*:|www\.)/i.test(to)) relative.push(to);
				return children;
			};
			Bun.markdown.render(served, { link: collect, image: collect });
			expect(relative, source).toEqual([]);
		}
	});

	test("names every page in llms.txt and holds each in llms-full.txt", () => {
		const index = read("llms.txt");
		expect(index.startsWith("# ")).toBe(true);
		const listed = Array.from(index.matchAll(/^- \[[^\]]+\]\((\S+)\): \S/gm), match => match[1]);
		const expected = sources.map(source => `${SITE_URL}/${markdownUrl(source)}`);
		expect(listed).toEqual(expected);
		const full = read("llms-full.txt");
		for (const source of sources) expect(full).toContain(`${SITE_URL}/${markdownUrl(source)}\n\n${read(markdownUrl(source)).trim()}\n`);
	});
});

test("a missing page fails the build by name, unless missing pages are allowed", () => {
	const empty = mkdtempSync(join(tmpdir(), "omp-mesh-site-test-"));
	try {
		mkdirSync(join(empty, "site/docs"), { recursive: true });
		writeFileSync(join(empty, "site/docs/here.md"), "# Here\n\nThis one exists.\n");
		const nav = [{ heading: "Start", items: [{ source: "site/docs/here.md" }, { source: "site/docs/gone.md" }] }];
		expect(() => loadPages(empty, nav, false)).toThrow("site/docs/gone.md");
		expect(loadPages(empty, nav, true).map(page => [page.source, page.missing])).toEqual([
			["site/docs/here.md", false],
			["site/docs/gone.md", true],
		]);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});
