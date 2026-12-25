import { statSync } from "node:fs";
import { join, posix } from "node:path";
import { BLOB_URL, markdownUrl, pageUrl, rootPrefix, TREE_URL } from "./config";

/** Files under here are copied to the site root. */
export const PUBLIC_DIR = "site/public/";

export type LinkTarget =
	| { kind: "page"; source: string; anchor?: string }
	| { kind: "asset"; path: string }
	| { kind: "url"; url: string }
	| { kind: "broken"; reason: string };

export interface LinkRecord {
	/** Repo-relative source of the Markdown that holds the link. */
	from: string;
	/** The href as written. */
	href: string;
	target: LinkTarget;
}

export interface RepoView {
	/** True when `source` (repo-relative) is a page of the site. */
	isPage(source: string): boolean;
	kind(path: string): "file" | "dir" | undefined;
}

export function createRepoView(root: string, pageSources: readonly string[]): RepoView {
	const pages = new Set(pageSources);
	return {
		isPage: source => pages.has(source),
		kind(path) {
			const stat = statSync(join(root, path), { throwIfNoEntry: false });
			return stat ? (stat.isDirectory() ? "dir" : "file") : undefined;
		},
	};
}

/** Resolve an href written in the repository file `from`. */
export function resolveHref(from: string, href: string, repo: RepoView): LinkTarget {
	// A scheme, or GFM's bare `www.` autolink.
	if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|www\.)/i.test(href)) return { kind: "url", url: href };
	if (href.startsWith("#")) return { kind: "page", source: from, anchor: href.slice(1) };
	const hash = href.indexOf("#");
	const path = hash === -1 ? href : href.slice(0, hash);
	const anchor = hash === -1 ? undefined : href.slice(hash + 1);
	const target = path.startsWith("/") ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(from), path));
	if (target === ".." || target.startsWith("../")) return { kind: "broken", reason: "leaves the repository" };
	if (repo.isPage(target)) return anchor ? { kind: "page", source: target, anchor } : { kind: "page", source: target };
	const kind = repo.kind(target);
	if (kind === undefined) return { kind: "broken", reason: `${target} does not exist` };
	if (kind === "file" && target.startsWith(PUBLIC_DIR)) return { kind: "asset", path: target.slice(PUBLIC_DIR.length) };
	return { kind: "url", url: (kind === "dir" ? TREE_URL : BLOB_URL) + target + (anchor ? `#${anchor}` : "") };
}

/** The href of a target on the HTML page at `fromUrl`, relative so that the site also works under a subpath. */
export function hrefFor(fromUrl: string, fromSource: string, target: LinkTarget): string {
	if (target.kind === "url") return target.url;
	if (target.kind === "asset") return rootPrefix(fromUrl) + target.path;
	if (target.kind === "broken") return "#";
	if (target.source === fromSource && target.anchor) return `#${target.anchor}`;
	return rootPrefix(fromUrl) + pageUrl(target.source) + (target.anchor ? `#${target.anchor}` : "");
}

/** The href of a link in a page's Markdown as it is served: absolute, and pages as their `.md`. */
export function markdownHref(from: string, href: string, repo: RepoView, siteUrl: string): string {
	if (href.startsWith("#")) return href;
	const target = resolveHref(from, href, repo);
	if (target.kind === "url") return target.url;
	if (target.kind === "asset") return `${siteUrl}/${target.path}`;
	if (target.kind === "broken") return href;
	return `${siteUrl}/${markdownUrl(target.source)}${target.anchor ? `#${target.anchor}` : ""}`;
}

/** Rewrite the destinations of one block of Markdown, leaving code spans and every other byte as they are. */
function rewriteInline(block: string, rewrite: (href: string) => string): string {
	let out = "";
	let done = 0;
	let i = 0;
	// Unescaped `[` still waiting for their `]`: only such a pair starts a link.
	let brackets = 0;
	const replace = (start: number, end: number) => {
		out += block.slice(done, start) + rewrite(block.slice(start, end));
		done = i = end;
	};
	const definition = /^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?)([^\s>]+)/.exec(block);
	if (definition) replace(definition[1]!.length, definition[0].length);
	while (i < block.length) {
		const char = block[i];
		if (char === "\\") {
			i += 2;
		} else if (char === "`") {
			const run = /`+/y;
			run.lastIndex = i;
			const open = run.exec(block)![0].length;
			i += open;
			const rest = /`+/g;
			rest.lastIndex = i;
			for (let close = rest.exec(block); close; close = rest.exec(block)) {
				if (close[0].length !== open) continue;
				i = close.index + open;
				break;
			}
		} else if (char === "[") {
			brackets++;
			i++;
		} else if (char === "]" && brackets > 0 && block[i + 1] === "(") {
			brackets--;
			let start = i + 2;
			while (/\s/.test(block[start] ?? "")) start++;
			let end = start;
			if (block[start] === "<") {
				end = block.indexOf(">", ++start);
			} else {
				for (let depth = 0; end < block.length && !/\s/.test(block[end]!); end++) {
					if (block[end] === "(") depth++;
					else if (block[end] === ")" && depth-- === 0) break;
				}
			}
			if (end > start) replace(start, end);
			else i += 2;
		} else {
			if (char === "]" && brackets > 0) brackets--;
			i++;
		}
	}
	return out + block.slice(done);
}

/** `markdown` with every link and image destination passed through `rewrite`; code and everything else stays byte for byte. */
export function rewriteLinks(markdown: string, rewrite: (href: string) => string): string {
	const out: string[] = [];
	let block: string[] = [];
	let fence: string | undefined;
	const flush = () => {
		if (block.length > 0) out.push(rewriteInline(block.join("\n"), rewrite));
		block = [];
	};
	for (const line of markdown.split("\n")) {
		const marker = /^(?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence !== undefined) {
			out.push(line);
			if (marker?.[1]!.startsWith(fence) && marker[2]!.trim() === "") fence = undefined;
		} else if (marker) {
			flush();
			fence = marker[1];
			out.push(line);
		} else if (line.trim() === "") {
			flush();
			out.push(line);
		} else {
			// A code span cannot reach into the next list item, heading, table row or definition.
			if (/^(?:[ \t]*>)*[ \t]*(?:[-*+] |\d+[.)] |#{1,6} |\||\[[^\]]+\]:)/.test(line)) flush();
			block.push(line);
		}
	}
	flush();
	return out.join("\n");
}

/** One line per problem: a broken target, or a page anchor that no heading of that page carries. Pages without `ids` are not checked. */
export function checkLinks(records: readonly LinkRecord[], ids: ReadonlyMap<string, ReadonlySet<string>>): string[] {
	const problems: string[] = [];
	for (const { from, href, target } of records) {
		if (target.kind === "broken") problems.push(`${from}: ${href}: ${target.reason}`);
		else if (target.kind === "page" && target.anchor && ids.get(target.source)?.has(target.anchor) === false) {
			problems.push(`${from}: ${href}: no heading #${target.anchor} in ${target.source}`);
		}
	}
	return problems;
}
