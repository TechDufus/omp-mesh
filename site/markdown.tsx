import { renderMermaidSVG } from "beautiful-mermaid";
import { Check, Copy } from "lucide-react";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hrefFor, type LinkRecord, type RepoView, resolveHref } from "./links";

export const PARSER_OPTIONS = { autolinks: true } as const;

/** Anchors as GitHub makes them, so that a link with `#…` works there and on the site. One per document, fed every heading in order. */
export function slugger(): (text: string) => string {
	const used = new Map<string, number>();
	return text => {
		const base = text
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
			.replaceAll(" ", "-");
		let slug = base;
		while (used.has(slug)) {
			const next = used.get(base)! + 1;
			used.set(base, next);
			slug = `${base}-${next}`;
		}
		used.set(slug, 0);
		return slug;
	};
}

function textOf(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
	return "";
}

export interface Heading {
	level: 2 | 3;
	id: string;
	text: string;
}

export interface RenderContext {
	/** Repo-relative source of the Markdown. */
	source: string;
	/** Page URL relative to the site root. */
	url: string;
	repo: RepoView;
	/** Every link rendered is appended here for the build's link check. */
	links: LinkRecord[];
}

export interface RenderedDoc {
	/** Anchor of the `# Title`, which the page draws itself. */
	titleId: string;
	/** The page without its title. */
	html: string;
	headings: Heading[];
	ids: Set<string>;
}

function CodeBlock({ language, text }: { language: string; text: string }) {
	return (
		<div className="code">
			<div className="code-head">
				<span className="label">{language}</span>
				<button type="button" className="btn" data-variant="quiet" data-copy="">
					<Copy className="copy-idle" size={14} aria-hidden="true" />
					<Check className="copy-done" size={14} aria-hidden="true" />
					<span className="copy-idle">Copy</span>
					<span className="copy-done">Copied</span>
				</button>
			</div>
			<pre>
				<code>{text}</code>
			</pre>
		</div>
	);
}

/** Drawn at build time, in the site's colours, so that it follows the theme. */
function diagram(text: string, source: string): string {
	try {
		return (
			renderMermaidSVG(text, {
				bg: "var(--ground)",
				fg: "var(--ink)",
				line: "var(--ink-faint)",
				accent: "var(--magenta)",
				muted: "var(--ink-dim)",
				surface: "var(--raise)",
				border: "var(--line-strong)",
				font: "Geist Variable",
				transparent: true,
			})
				// The library asks Google for the font, which the site serves itself.
				.replace(/@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);\s*/g, "")
		);
	} catch (error) {
		throw new Error(`site: ${source}: mermaid diagram failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function renderDoc(markdown: string, ctx: RenderContext): RenderedDoc {
	const slug = slugger();
	const headings: Heading[] = [];
	const ids = new Set<string>();
	let titleId: string | undefined;

	const idFor = (children: ReactNode): string => {
		const id = slug(textOf(children));
		ids.add(id);
		return id;
	};
	const anchored = (Tag: "h2" | "h3" | "h4" | "h5" | "h6") =>
		function AnchoredHeading({ children }: { children?: ReactNode }) {
			const id = idFor(children);
			const text = textOf(children);
			if (Tag === "h2" || Tag === "h3") headings.push({ level: Tag === "h2" ? 2 : 3, id, text });
			return (
				<Tag id={id} className="doc-heading">
					{children}
					<a className="heading-anchor" href={`#${id}`} aria-label={`Link to ${text}`}>
						#
					</a>
				</Tag>
			);
		};
	const href = (written: string): string => {
		const target = resolveHref(ctx.source, written, ctx.repo);
		ctx.links.push({ from: ctx.source, href: written, target });
		return hrefFor(ctx.url, ctx.source, target);
	};
	const cell = (Tag: "th" | "td") =>
		function Cell({ align, children }: { align?: "left" | "center" | "right"; children?: ReactNode }) {
			return <Tag data-align={align}>{children}</Tag>;
		};

	const body = Bun.markdown.react(
		markdown,
		{
			h1: ({ children }: { children?: ReactNode }) => {
				if (titleId !== undefined) throw new Error(`site: ${ctx.source} has a second "# Title" line`);
				titleId = idFor(children);
				return null;
			},
			h2: anchored("h2"),
			h3: anchored("h3"),
			h4: anchored("h4"),
			h5: anchored("h5"),
			h6: anchored("h6"),
			a: ({ href: written, children }: { href: string; children?: ReactNode }) => <a href={href(written)}>{children}</a>,
			img: ({ src, alt }: { src: string; alt?: string }) => <img src={href(src)} alt={alt ?? ""} loading="lazy" decoding="async" />,
			// An option or a name stays whole; a browser would break it after a hyphen.
			code: ({ children }: { children?: ReactNode }) => {
				const text = textOf(children);
				return <code className={text.length <= 24 && !/\s/.test(text) ? "whole" : undefined}>{children}</code>;
			},
			pre: ({ language, children }: { language?: string; children?: ReactNode }) => {
				const text = textOf(children).replace(/\n$/, "");
				if (language === "mermaid") {
					return (
						<figure className="panel diagram">
							<figcaption className="panel-name">Diagram</figcaption>
							<div tabIndex={0} dangerouslySetInnerHTML={{ __html: diagram(text, ctx.source) }} />
						</figure>
					);
				}
				return <CodeBlock language={language || "text"} text={text} />;
			},
			table: ({ children }: { children?: ReactNode }) => (
				<div className="table-wrap">
					<table>{children}</table>
				</div>
			),
			th: cell("th"),
			td: cell("td"),
			blockquote: ({ children }: { children?: ReactNode }) => (
				<div className="note" role="note">
					{children}
				</div>
			),
			html: () => {
				throw new Error(`site: ${ctx.source} contains a raw HTML block, which the site does not render`);
			},
		},
		PARSER_OPTIONS,
	);
	// The overrides run while React renders, in the order of the document.
	const html = renderToStaticMarkup(body);
	if (titleId === undefined) throw new Error(`site: ${ctx.source} has no "# Title" line`);
	return { titleId, html, headings, ids };
}
