// What the pages are made from: their Markdown, and the plain-text files built from it for agents.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { markdownUrl, pageUrl } from "./config";
import { type NavGroup, validateNav } from "./nav";

export interface Page {
	/** Repo-relative Markdown source, e.g. `site/docs/relay.md`. */
	source: string;
	/** Page URL relative to the site root. */
	url: string;
	/** The navigation group. */
	group: string;
	title: string;
	description: string;
	markdown: string;
	/** Only with `allowMissing`: the Markdown is a note that stands in for it. */
	missing: boolean;
}

const DOCS_DIR = "site/docs";

export function titleOf(markdown: string, source: string): string {
	const title = /^# (.+)$/m.exec(markdown)?.[1]?.replace(/`/g, "").trim();
	if (!title) throw new Error(`site: ${source} has no "# Title" line`);
	return title;
}

/** The first sentence of the first paragraph, as plain text of at most 200 characters. */
export function describe(markdown: string): string {
	const blocks: string[][] = [[]];
	let fenced = false;
	for (const line of markdown.split("\n")) {
		if (/^(```|~~~)/.test(line)) fenced = !fenced;
		if (!fenced && line.trim() === "") blocks.push([]);
		else blocks.at(-1)!.push(line);
	}
	const block = blocks.find(lines => lines.length > 0 && !/^(?:#|```|~~~|\||>|[-*+] |\d+\. |<)/.test(lines[0]!));
	if (!block) return "";
	const text = Bun.markdown
		.render(block.join("\n"), { paragraph: children => children })
		.replace(/\s+/g, " ")
		.trim();
	const sentence = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
	if (sentence.length <= 200) return sentence;
	return `${sentence.slice(0, Math.max(sentence.lastIndexOf(" ", 200), 1))}…`;
}

/**
 * Every page of `nav`, in its order. A page whose Markdown is missing fails with its name,
 * or with `allowMissing` stands in as a short note, so that the others can be looked at.
 */
export function loadPages(root: string, nav: NavGroup[], allowMissing: boolean): Page[] {
	const dir = join(root, DOCS_DIR);
	const files = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".md")) : [];
	validateNav(
		nav,
		files.sort().map(name => `${DOCS_DIR}/${name}`),
	);
	const pages = nav.flatMap(group =>
		group.items.map(({ source, description }) => {
			const file = join(root, source);
			const missing = !existsSync(file);
			const markdown = missing ? `# ${posix.basename(source, ".md")}\n\nThis page is not written yet.\n` : readFileSync(file, "utf8");
			return {
				source,
				url: pageUrl(source),
				group: group.heading,
				title: titleOf(markdown, source),
				description: description ?? describe(markdown),
				markdown,
				missing,
			};
		}),
	);
	const missing = pages.filter(page => page.missing).map(page => page.source);
	if (missing.length > 0 && !allowMissing) throw new Error(`site: missing documentation: ${missing.join(", ")}`);
	return pages;
}

/** https://llmstxt.org: the introduction, then the pages by group with their Markdown URL and description. */
export function llmsTxt(intro: string, pages: readonly Page[], siteUrl: string): string {
	let text = `${intro.trim()}\n`;
	let group: string | undefined;
	for (const page of pages) {
		if (page.group !== group) {
			group = page.group;
			text += `\n## ${group}\n\n`;
		}
		text += `- [${page.title}](${siteUrl}/${markdownUrl(page.source)}): ${page.description}\n`;
	}
	return text;
}

/** All pages in one file, each preceded by its URL. */
export function llmsFull(documents: readonly { url: string; markdown: string }[]): string {
	return documents.map(document => `${document.url}\n\n${document.markdown.trim()}\n`).join("\n\n");
}
