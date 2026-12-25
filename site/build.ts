// Builds the website: `bun site/build.ts [--out site/dist] [--site-url https://…] [--allow-missing]`.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { createElement } from "react";
import { DOCS_INDEX_URL, markdownUrl, pageUrl, rootPrefix, SITE_URL } from "./config";
import { llmsFull, llmsTxt, loadPages } from "./content";
import { checkLinks, createRepoView, type LinkRecord, markdownHref, resolveHref, rewriteLinks } from "./links";
import { renderDoc } from "./markdown";
import { LLMS_INTRO, NAV } from "./nav";
import { DocPage, DocsIndex, NotFound } from "./pages/DocPage";
import { type DocumentProps, ICON_FILES, renderPage } from "./pages/Document";
import { Landing } from "./pages/Landing";
import { type SearchEntry, sectionsOf } from "./search";

export interface BuildOptions {
	/** Repository root. */
	root: string;
	/** Directory the site is written to; it is deleted first. */
	out: string;
	/** Origin (plus any subpath) the site is served from, without a trailing slash. */
	siteUrl: string;
	/** Build although documentation pages are not there yet. */
	allowMissing?: boolean;
}

const FONTS = ["geist", "jetbrains-mono"];

const CSS_BANNER = "/*! Fonts: Geist and JetBrains Mono, SIL Open Font License 1.1 (LICENSE-geist.txt, LICENSE-jetbrains-mono.txt). */\n";

const BUNDLE_NAMING = "assets/[name]-[hash].[ext]";

/** Bun inlines the woff2 files into the style sheet as data URLs whatever `loader` says. */
const INLINE_FONT = /url\((["']?)data:font\/woff2;base64,([A-Za-z0-9+/=]+)\1\)/g;

/** A `url()` from the site's root, as written in `url("/sky.png")`. */
const ROOT_URL = /url\((["']?)\/(?!\/)/g;

async function bundle(entrypoint: string): Promise<Bun.BuildArtifact[]> {
	const result = await Bun.build({
		entrypoints: [entrypoint],
		// `url("/sky.png")` in a style sheet names a file of `site/public`, not one to bundle.
		external: ["/*"],
		target: "browser",
		minify: true,
		// What only the landing page imports becomes a file of its own.
		splitting: true,
		naming: { entry: BUNDLE_NAMING, chunk: BUNDLE_NAMING, asset: BUNDLE_NAMING },
		throw: false,
	});
	if (!result.success) throw new Error(`site: bundling failed: ${result.logs.map(log => log.message).join("\n")}`);
	return result.outputs;
}

/** Bundle the client script and the style sheet into `<out>/assets/`; returns their site-root-relative paths. */
async function bundleAssets(root: string, out: string): Promise<{ css: string; js: string }> {
	let js: string | undefined;
	for (const output of await bundle(join(root, "site/client/main.ts"))) {
		const path = output.path.replace(/^\.\//, "");
		if (output.kind === "entry-point") js = path;
		writeOut(out, path, new Uint8Array(await output.arrayBuffer()));
	}
	const sheet = (await bundle(join(root, "site/styles/site.css"))).find(output => output.path.endsWith(".css"));
	if (js === undefined || !sheet) throw new Error("site: bundling produced no style sheet or no script");
	const css = sheet.path.replace(/^\.\//, "");
	const text = (await sheet.text())
		.replace(INLINE_FONT, (_match, _quote: string, base64: string) => {
			const bytes = Buffer.from(base64, "base64");
			const name = `font-${Bun.hash(bytes).toString(36)}.woff2`;
			writeOut(out, join(dirname(css), name), bytes);
			return `url(${name})`;
		})
		// Relative to the style sheet in `assets/`, so that the site also works under a subpath.
		.replace(ROOT_URL, "url($1../");
	writeOut(out, css, CSS_BANNER + text);
	return { css, js };
}

function writeOut(out: string, path: string, content: string | Uint8Array): void {
	const file = join(out, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

export async function buildSite({ root, out, siteUrl, allowMissing = false }: BuildOptions): Promise<{ pages: number; entries: number }> {
	const base = resolve(root);
	const target = resolve(out);
	// The folder is emptied first: in the repository that may only be its own.
	const inside = target === base || target.startsWith(base + sep);
	if (inside ? target !== join(base, "site/dist") : base.startsWith(target.endsWith(sep) ? target : target + sep)) throw new Error(`site: refusing to clean ${out}`);

	const pages = loadPages(base, NAV, allowMissing);
	const introFile = join(base, LLMS_INTRO);
	if (!existsSync(introFile) && !allowMissing) throw new Error(`site: missing documentation: ${LLMS_INTRO}`);
	const intro = existsSync(introFile) ? readFileSync(introFile, "utf8") : "# omp-mesh\n";
	const { version }: { version: string } = JSON.parse(readFileSync(join(base, "release/package.json"), "utf8"));

	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	const assets = await bundleAssets(base, target);
	const publicDir = join(base, "site/public");
	if (existsSync(publicDir)) cpSync(publicDir, target, { recursive: true });
	const icons = ICON_FILES.filter(file => existsSync(join(target, file)));
	for (const font of FONTS) {
		const license = join(dirname(Bun.resolveSync(`@fontsource-variable/${font}/package.json`, join(base, "site"))), "LICENSE");
		copyFileSync(license, join(target, "assets", `LICENSE-${font}.txt`));
	}

	const repo = createRepoView(
		base,
		pages.map(page => page.source),
	);
	const links: LinkRecord[] = [];
	const ids = new Map<string, ReadonlySet<string>>();
	const entries: SearchEntry[] = [];
	const files = new Map<string, string>();
	const write = (path: string, props: Omit<DocumentProps, "siteUrl" | "icons" | "css" | "js">) =>
		files.set(path, renderPage({ ...props, siteUrl, icons, ...assets }));

	const documents = pages.map(page => {
		const doc = renderDoc(page.markdown, { source: page.source, url: page.url, repo, links });
		// Anchors into a page that is not written yet cannot be checked.
		if (!page.missing) {
			ids.set(page.source, doc.ids);
			entries.push(...sectionsOf(page.title, page.url, page.markdown));
		}
		write(`${page.url}index.html`, {
			url: page.url,
			title: `${page.title} · omp-mesh docs`,
			description: page.description,
			kind: "docs",
			markdown: markdownUrl(page.source),
			children: createElement(DocPage, { pages, page, doc }),
		});
		const markdown = rewriteLinks(page.markdown, href => markdownHref(page.source, href, repo, siteUrl));
		files.set(markdownUrl(page.source), markdown);
		return { url: `${siteUrl}/${markdownUrl(page.source)}`, markdown };
	});

	write("index.html", {
		url: "",
		title: "omp-mesh connects the omp instances of a team",
		description:
			"Connects the omp instances of a team through a relay you host, within the projects each person has access to. Between one person's machines agents write to each other today; messages between different people's agents are built, but still switched off.",
		kind: "landing",
		children: createElement(Landing, { version, prefix: rootPrefix("") }),
	});
	write(`${DOCS_INDEX_URL}index.html`, {
		url: DOCS_INDEX_URL,
		title: "Documentation · omp-mesh",
		description: "How omp-mesh works, how to run a relay, give people access to projects and connect machines, and how agents use it.",
		kind: "docs",
		markdown: "llms.txt",
		children: createElement(DocsIndex, { pages }),
	});
	write("404.html", {
		url: "",
		title: "Not found · omp-mesh",
		description: "This page does not exist.",
		kind: "docs",
		baseHref: `${siteUrl}/`,
		children: createElement(NotFound),
	});

	const introText = rewriteLinks(intro, href => {
		links.push({ from: LLMS_INTRO, href, target: resolveHref(LLMS_INTRO, href, repo) });
		return markdownHref(LLMS_INTRO, href, repo, siteUrl);
	});
	files.set("llms.txt", llmsTxt(introText, pages, siteUrl));
	files.set("llms-full.txt", llmsFull(documents));

	const problems = checkLinks(links, ids);
	if (problems.length > 0) throw new Error(`site: broken links\n  ${problems.join("\n  ")}`);

	files.set("search.json", JSON.stringify(entries));
	const locations = ["", DOCS_INDEX_URL, ...pages.map(page => pageUrl(page.source))];
	files.set(
		"sitemap.xml",
		`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locations.map(url => `\t<url><loc>${siteUrl}/${url}</loc></url>\n`).join("")}</urlset>\n`,
	);
	files.set("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${siteUrl}/sitemap.xml\n`);
	for (const [path, content] of files) writeOut(target, path, content);

	return { pages: 2 + pages.length, entries: entries.length };
}

if (import.meta.main) {
	try {
		const { values } = parseArgs({
			args: Bun.argv.slice(2),
			options: { out: { type: "string" }, "site-url": { type: "string" }, "allow-missing": { type: "boolean" } },
			strict: true,
			allowPositionals: false,
		});
		const root = resolve(import.meta.dir, "..");
		const out = resolve(values.out ?? join(root, "site/dist"));
		const siteUrl = (values["site-url"] ?? SITE_URL).replace(/\/+$/, "");
		const { pages, entries } = await buildSite({ root, out, siteUrl, allowMissing: values["allow-missing"] });
		console.log(`site: ${pages} pages, ${entries} search entries → ${out}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
