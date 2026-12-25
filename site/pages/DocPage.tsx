import { ArrowLeft, ArrowRight, Check, ChevronDown, Copy, FileText, Pencil, Search, X } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { DOCS_INDEX_URL, EDIT_URL, markdownUrl, pageUrl, rootPrefix } from "../config";
import type { Page } from "../content";
import type { Heading, RenderedDoc } from "../markdown";
import { TASKS } from "../nav";

/** The documentation's frame: the sky the integrator draws, the navigation, and the columns. */
function Shell({ url, active, pages, children }: { url: string; active?: Page; pages: readonly Page[]; children: ReactNode }) {
	const prefix = rootPrefix(url);
	return (
		<div className="doc-shell">
			<div className="doc-sky" aria-hidden="true" />
			{/* Small screens: the bar under the top bar, which opens the navigation. */}
			<button type="button" className="doc-bar label" popoverTarget="doc-nav">
				<span className="doc-bar-docs">Docs</span>
				<span aria-hidden="true">·</span>
				<span className="doc-bar-page">{active?.title ?? "Overview"}</span>
				<ChevronDown size={14} aria-hidden="true" />
			</button>
			{/* A popover, so that the drawer of small screens opens, closes and takes the keyboard without a script. */}
			<nav className="doc-nav" id="doc-nav" popover="auto" aria-label="Documentation">
				<button type="button" className="btn doc-nav-close" data-variant="quiet" data-icon="" popoverTarget="doc-nav" popoverTargetAction="hide" aria-label="Close navigation">
					<X size={18} aria-hidden="true" />
				</button>
				{[...Map.groupBy(pages, page => page.group)].map(([group, members], index) => (
					<div key={group} className="doc-nav-group">
						<p className="label">{group}</p>
						<ul>
							{index === 0 && (
								<li>
									<a href={prefix + DOCS_INDEX_URL} aria-current={active === undefined ? "page" : undefined}>
										Overview
									</a>
								</li>
							)}
							{members.map(page => (
								<li key={page.source}>
									<a href={prefix + page.url} aria-current={page === active ? "page" : undefined}>
										{page.title}
									</a>
								</li>
							))}
						</ul>
					</div>
				))}
			</nav>
			{children}
		</div>
	);
}

/** Above a title: where the page is, a hairline, and the way on. */
function RunningHead({ group, next, prefix }: { group: string; next?: Page; prefix: string }) {
	return (
		<div className="doc-running label">
			<span>{group}</span>
			<span className="doc-running-rule" aria-hidden="true" />
			{next && (
				<a href={prefix + next.url}>
					<span className="visually-hidden">Next page: </span>
					{next.title}
					<span aria-hidden="true"> →</span>
				</a>
			)}
		</div>
	);
}

function Outline({ headings }: { headings: readonly Heading[] }) {
	return (
		<ul>
			{headings.map(heading => (
				<li key={heading.id} data-level={heading.level}>
					<a href={`#${heading.id}`}>{heading.text}</a>
				</li>
			))}
		</ul>
	);
}

export function DocPage({ pages, page, doc }: { pages: readonly Page[]; page: Page; doc: RenderedDoc }) {
	const prefix = rootPrefix(page.url);
	const at = pages.indexOf(page);
	const prev = pages[at - 1];
	const next = pages[at + 1];
	const markdown = prefix + markdownUrl(page.source);
	const outline = doc.headings.length >= 2;
	return (
		<Shell url={page.url} active={page} pages={pages}>
			<main id="content" className="doc-main">
				<article className="doc-article">
					<RunningHead group={page.group} next={next} prefix={prefix} />
					<header className="doc-head">
						<h1 id={doc.titleId}>{page.title}</h1>
						<div className="doc-actions">
							<button type="button" className="btn" data-variant="quiet" data-copy="" data-copy-url={markdown}>
								<Copy className="copy-idle" size={14} aria-hidden="true" />
								<Check className="copy-done" size={14} aria-hidden="true" />
								<span className="copy-idle">Copy as Markdown</span>
								<span className="copy-done">Copied</span>
							</button>
							<a className="btn" data-variant="quiet" href={markdown}>
								<FileText size={14} aria-hidden="true" />
								View as Markdown
							</a>
						</div>
					</header>
					{outline && (
						<details className="doc-outline">
							<summary className="label">On this page</summary>
							<Outline headings={doc.headings} />
						</details>
					)}
					<div className="prose" dangerouslySetInnerHTML={{ __html: doc.html }} />
					<footer className="doc-foot">
						<nav className="doc-pager" aria-label="Previous and next page">
							{prev && (
								<a href={prefix + prev.url} rel="prev">
									<ArrowLeft size={16} aria-hidden="true" />
									<span className="visually-hidden">Previous: </span>
									{prev.title}
								</a>
							)}
							{next && (
								<a href={prefix + next.url} rel="next">
									<span className="visually-hidden">Next: </span>
									{next.title}
									<ArrowRight size={16} aria-hidden="true" />
								</a>
							)}
						</nav>
						<a className="doc-edit" href={EDIT_URL + page.source}>
							<Pencil size={14} aria-hidden="true" />
							Edit on GitHub
						</a>
					</footer>
				</article>
			</main>
			{outline && (
				<aside className="doc-toc">
					<p className="label" id="doc-toc-title">
						On this page
					</p>
					<nav aria-labelledby="doc-toc-title">
						<Outline headings={doc.headings} />
					</nav>
				</aside>
			)}
		</Shell>
	);
}

/** The page at `docs/`: three ways in, then every page by what a reader wants to do. */
export function DocsIndex({ pages }: { pages: readonly Page[] }) {
	const prefix = rootPrefix(DOCS_INDEX_URL);
	const bySource = new Map(pages.map(page => [page.source, page]));
	return (
		<Shell url={DOCS_INDEX_URL} pages={pages}>
			<main id="content" className="doc-main">
				<article className="doc-article">
					<RunningHead group="Documentation" next={pages[0]} prefix={prefix} />
					<header className="doc-head">
						<h1>Overview</h1>
					</header>
					<p className="doc-lede">
						With omp-mesh, the omp agents on your laptop, your desktop and your servers see what the others are working on and write to each other. A team can share one relay: then everybody sees who is at work on their projects, on which branch and on which issue.
					</p>
					<ul className="doc-ways">
						<li>
							<a href={prefix + pageUrl("site/docs/quickstart.md")}>
								Set it up yourself
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>The quickstart takes you from nothing to the first message between two of your machines.</p>
						</li>
						<li>
							<a href={prefix + pageUrl("site/docs/agent-setup.md")}>
								Let an agent do it
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Paste one prompt into omp; it runs the commands and stops where the decision is yours.</p>
						</li>
						<li>
							<a href={`${prefix}${pageUrl("site/docs/concepts.md")}#several-people-on-one-relay`}>
								Share it with a team
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Projects, teams, who is on what, and one console for all of it. Messages between the agents of different people are built, and still switched off.</p>
						</li>
						<li>
							<a href="#find">
								Look something up
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Every page is listed below, by what you want to do.</p>
							<button type="button" className="btn js-only" data-search-open="">
								<Search size={16} aria-hidden="true" />
								Search the docs
							</button>
						</li>
					</ul>
					<div className="prose">
						<h2 id="find">Find what you need</h2>
						<div className="table-wrap">
							<table className="doc-tasks">
								<thead>
									<tr>
										<th scope="col">You want to …</th>
										<th scope="col">Start with …</th>
									</tr>
								</thead>
								<tbody>
									{TASKS.map(task => (
										<tr key={task.want}>
											<td>{task.want}</td>
											<td>
												{task.sources.map((source, i) => {
													const page = bySource.get(source);
													if (!page) throw new Error(`site: TASKS in site/nav.ts names ${source}, which is no page`);
													return (
														<Fragment key={source}>
															{i > 0 && ", "}
															<a href={prefix + page.url}>{page.title}</a>
														</Fragment>
													);
												})}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</div>
				</article>
			</main>
		</Shell>
	);
}

/** Served as `404.html` at any path: the document's `<base>` makes these links resolve against the site root. */
export function NotFound() {
	return (
		<main id="content" className="not-found">
			<h1>Page not found</h1>
			<p>This page does not exist, or it has moved.</p>
			<div>
				<a className="btn" data-variant="primary" href="./">
					Home
				</a>
				<a className="btn" href={DOCS_INDEX_URL}>
					Documentation
				</a>
			</div>
		</main>
	);
}
