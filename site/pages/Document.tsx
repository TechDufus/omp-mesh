import { Moon, Search, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DOCS_INDEX_URL, pageUrl, REPO_URL, rootPrefix, STORAGE_THEME } from "../config";
import { GitHubMark, MeshMark } from "./icons";

/** Without scripts, or when one of ours does not load, `data-js` is missing and the style sheet shows everything at once. */
const MARK_JS = `document.documentElement.dataset.js="";addEventListener("error",function(e){if(e.target instanceof HTMLScriptElement)delete document.documentElement.dataset.js},true);`;

/** The page is dark until somebody chose light; applied before first paint. `client/theme.ts` owns the same key and values. */
const APPLY_THEME = `try{if(localStorage.getItem(${JSON.stringify(STORAGE_THEME)})==="light"){document.documentElement.dataset.theme="light";document.querySelector('meta[name="theme-color"]').content="#fafaf9"}}catch(e){}`;

const ICONS = [
	{ file: "favicon.svg", rel: "icon", type: "image/svg+xml" },
	{ file: "favicon-32.png", rel: "icon", type: "image/png", sizes: "32x32" },
	{ file: "apple-touch-icon.png", rel: "apple-touch-icon" },
] as const;

export const ICON_FILES: readonly string[] = ICONS.map(icon => icon.file);

export interface DocumentProps {
	/** The page's URL relative to the site root: "" or a directory ending in "/". */
	url: string;
	title: string;
	description: string;
	siteUrl: string;
	/** Site-root-relative paths of the bundle. */
	css: string;
	js: string;
	/** Which of `ICON_FILES` the site has. */
	icons: readonly string[];
	/** The landing page is always dark, and has no theme switch and no search. */
	kind: "landing" | "docs";
	/** Site-root-relative Markdown form of the page. */
	markdown?: string;
	/** Only the 404 page sets it: it is served at any path. */
	baseHref?: string;
	children: ReactNode;
}

function Document({ url, title, description, siteUrl, css, js, icons, kind, markdown, baseHref, children }: DocumentProps) {
	const prefix = rootPrefix(url);
	const canonical = `${siteUrl}/${url}`;
	const docs = kind === "docs";
	return (
		<html lang="en" data-theme="dark" data-root={prefix}>
			<head>
				<meta charSet="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				{baseHref !== undefined && <base href={baseHref} />}
				<title>{title}</title>
				<meta name="description" content={description} />
				<meta name="color-scheme" content={docs ? "dark light" : "dark"} />
				<meta name="theme-color" content="#000000" />
				<link rel="canonical" href={canonical} />
				{markdown !== undefined && <link rel="alternate" type="text/markdown" href={prefix + markdown} />}
				<meta property="og:type" content="website" />
				<meta property="og:site_name" content="omp-mesh" />
				<meta property="og:title" content={title} />
				<meta property="og:description" content={description} />
				<meta property="og:url" content={canonical} />
				<meta property="og:image" content={`${siteUrl}/og.png`} />
				<meta property="og:image:width" content="1280" />
				<meta property="og:image:height" content="640" />
				<meta name="twitter:card" content="summary_large_image" />
				{ICONS.filter(icon => icons.includes(icon.file)).map(({ file, ...attributes }) => (
					<link key={file} {...attributes} href={prefix + file} />
				))}
				<script dangerouslySetInnerHTML={{ __html: docs ? MARK_JS + APPLY_THEME : MARK_JS }} />
				<link rel="stylesheet" href={prefix + css} />
				<script type="module" src={prefix + js} />
			</head>
			<body data-kind={kind}>
				{/* With a base address, `#content` would lead to another page. */}
				{baseHref === undefined && (
					<a className="skip-link" href="#content">
						Skip to content
					</a>
				)}
				<Topbar prefix={prefix} docs={docs} />
				{children}
				{docs && <SearchDialog />}
			</body>
		</html>
	);
}

function Topbar({ prefix, docs }: { prefix: string; docs: boolean }) {
	return (
		<header className="topbar">
			<a className="topbar-brand" href={prefix}>
				<MeshMark id="topbar" size={22} />
				omp mesh
			</a>
			<nav className="topbar-actions" aria-label="Site">
				<a className="btn" data-variant="quiet" href={prefix + DOCS_INDEX_URL}>
					Docs
				</a>
				<a className="btn topbar-hide-narrow" data-variant="quiet" href={prefix + pageUrl("site/docs/agent-setup.md")}>
					Agents
				</a>
				{docs && (
					<button type="button" className="btn js-only" data-variant="quiet" data-search-open="" aria-label="Search the documentation" aria-keyshortcuts="/ Control+K">
						<Search size={16} aria-hidden="true" />
						<span className="topbar-hide-narrow">Search</span>
						<span className="kbd topbar-hide-narrow" aria-hidden="true">
							/
						</span>
					</button>
				)}
				<a className="btn" data-variant="quiet" href={REPO_URL} aria-label="GitHub">
					<GitHubMark size={16} />
					<span className="topbar-hide-narrow">GitHub</span>
				</a>
				{docs ? (
					<button type="button" className="btn js-only" data-variant="quiet" data-icon="" data-theme-toggle="" aria-label="Light theme" aria-pressed="false">
						<Sun size={16} className="theme-to-light" aria-hidden="true" />
						<Moon size={16} className="theme-to-dark" aria-hidden="true" />
					</button>
				) : (
					<a className="btn topbar-start" href={prefix + pageUrl("site/docs/quickstart.md")}>
						Quickstart
					</a>
				)}
			</nav>
		</header>
	);
}

/** Closed until `client/search.ts` opens it and fills it from `search.json`. */
function SearchDialog() {
	return (
		<dialog className="search" data-search="" aria-label="Search the documentation">
			<div className="search-field">
				<Search size={16} aria-hidden="true" />
				<input type="search" role="combobox" aria-expanded="true" aria-controls="search-results" aria-label="Search the documentation" placeholder="Search the docs" autoComplete="off" spellCheck={false} />
				<button type="button" className="btn" data-variant="quiet" data-search-close="">
					Close
				</button>
			</div>
			<p className="search-status" role="status" />
			<ul id="search-results" className="search-results" role="listbox" aria-label="Results" />
		</dialog>
	);
}

export function renderPage(props: DocumentProps): string {
	return "<!doctype html>" + renderToStaticMarkup(<Document {...props} />);
}
