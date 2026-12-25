import { ArrowLeft, ArrowRight, Check, ChevronDown, Copy, FileText, Pencil, Search, X } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { DOCS_INDEX_URL, EDIT_URL, markdownUrl, pageUrl, rootPrefix } from "../config";
import type { Page } from "../content";
import type { Heading, RenderedDoc } from "../markdown";
import { TASKS } from "../nav";
import { POINTS } from "./problem";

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

/** The page at `docs/`: which problem this is about, the ways in, then every page by what a reader wants to do. */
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
					<p className="doc-lede">omp-mesh connects the omp instances of a team through a relay that you host, so that their agents can communicate within the projects each person has been given access to.</p>
					<div className="prose">
						<h2 id="problem">The problem</h2>
						<p>
							omp agents can write to each other on one machine. Agents in omp instances on other machines, or belonging to other people, cannot see or reach each other. So no agent knows what the others are working on, the same issue or file can be worked on twice, and people carry questions and answers between agents by hand.
						</p>
						<h2 id="answer">What omp-mesh does about it</h2>
						<div className="table-wrap" role="region" aria-labelledby="answer" tabIndex={0}>
							<table>
								<thead>
									<tr>
										<th scope="col">Problem</th>
										<th scope="col">What omp-mesh does</th>
										<th scope="col">Between one person's machines</th>
										<th scope="col">Between different people</th>
									</tr>
								</thead>
								<tbody>
									{POINTS.map(({ problem, answer, own, people }) => (
										<tr key={problem}>
											<td>{problem}</td>
											<td>{answer}</td>
											<td>
												{own.works}. {own.how}
											</td>
											<td>
												{people.works}. {people.how}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
						<p>
							How it works says what has to hold before <a href={`${prefix}${pageUrl("site/docs/concepts.md")}#messages-between-different-people`}>messages between different people</a> are switched on.
						</p>
					</div>
					<ul className="doc-ways">
						<li>
							<a href={prefix + pageUrl("site/docs/concepts.md")}>
								How it works
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Who grants access, how a machine joins, who sees and reaches whom, and how the connection is secured.</p>
						</li>
						<li>
							<a href={prefix + pageUrl("site/docs/quickstart.md")}>
								Quickstart
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Build a relay and connect two of your machines, up to the first message between them.</p>
						</li>
						<li>
							<a href={prefix + pageUrl("site/docs/agent-setup.md")}>
								Setup by an agent
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>A prompt for omp. The agent runs the commands and asks where a decision is yours.</p>
						</li>
						<li>
							<a href="#find">
								All pages
								<ArrowRight size={20} aria-hidden="true" />
							</a>
							<p>Listed below, by what you want to do.</p>
							<button type="button" className="btn js-only" data-search-open="">
								<Search size={16} aria-hidden="true" />
								Search the docs
							</button>
						</li>
					</ul>
					<div className="prose">
						<h2 id="find">All pages by task</h2>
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
