import { PARSER_OPTIONS, slugger } from "./markdown";

export interface SearchEntry {
	/** Page title. */
	p: string;
	/** Section heading; empty for a page's introduction. */
	h: string;
	/** Page URL relative to the site root, with `#id` for a section. */
	u: string;
	/** Section text, whitespace collapsed. */
	x: string;
}

const MARK = "\u0001";
const SEP = "\u0002";

/** One entry for a page's introduction and one for each `##` to `####` section. */
export function sectionsOf(title: string, url: string, markdown: string): SearchEntry[] {
	const rendered = Bun.markdown.render(
		markdown,
		{
			heading: (children, { level }) => `${MARK}${level}${SEP}${children}${MARK}`,
			paragraph: children => `${children}\n`,
			listItem: children => `${children}\n`,
			blockquote: children => `${children}\n`,
			tr: children => `${children}\n`,
			th: children => `${children} `,
			td: children => `${children} `,
			code: (children, meta) => (meta?.language === "mermaid" ? "" : `${children}\n`),
		},
		PARSER_OPTIONS,
	);
	// The same ids, in the same order, as the page's headings get.
	const slug = slugger();
	let current: SearchEntry = { p: title, h: "", u: url, x: "" };
	const entries = [current];
	// Even parts are text, odd parts are headings: `level SEP text`.
	rendered.split(MARK).forEach((part, index) => {
		if (index % 2 === 0) {
			current.x += part;
			return;
		}
		const [level, heading = ""] = part.split(SEP);
		const id = slug(heading);
		if (level === "2" || level === "3" || level === "4") {
			current = { p: title, h: heading, u: `${url}#${id}`, x: "" };
			entries.push(current);
		} else if (level !== "1") {
			current.x += `${heading}\n`;
		}
	});
	for (const entry of entries) entry.x = entry.x.replace(/\s+/g, " ").trim();
	return entries.filter(entry => entry.h !== "" || entry.x !== "");
}
