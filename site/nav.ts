export interface NavItem {
	/** Repository path of the Markdown the page is made from. */
	source: string;
	/** For a page whose first sentence was not written to describe it. */
	description?: string;
}

export interface NavGroup {
	heading: string;
	items: NavItem[];
}

/** The order of the documentation. Titles are each page's `# Title`; every `site/docs/*.md` page must be listed. */
export const NAV: NavGroup[] = [
	{
		heading: "Start",
		items: [{ source: "site/docs/quickstart.md" }, { source: "site/docs/concepts.md" }, { source: "site/docs/agent-setup.md" }],
	},
	{
		heading: "Set up",
		items: [{ source: "site/docs/relay.md" }, { source: "site/docs/machines.md" }, { source: "site/docs/configuration.md" }],
	},
	{
		heading: "Use",
		items: [{ source: "site/docs/using.md" }, { source: "site/docs/commands.md" }, { source: "site/docs/agents.md" }, { source: "site/docs/privacy.md" }],
	},
	{
		heading: "Run",
		items: [{ source: "site/docs/console.md" }, { source: "site/docs/operate.md" }, { source: "site/docs/troubleshooting.md" }],
	},
	{
		heading: "Reference",
		items: [
			{ source: "site/docs/relay-cli.md" },
			{ source: "docs/api.md", description: "Every operation under /api/v1: who may call it, what it takes and what it returns." },
			{ source: "docs/protocol.md", description: "What a client and the relay send each other, enough to write a client." },
		],
	},
];

/** The overview's table: what a reader wants to do, and the pages to start with. Every page is in one row. */
export const TASKS: { want: string; sources: string[] }[] = [
	{ want: "Learn how it works, and try it", sources: ["site/docs/concepts.md", "site/docs/quickstart.md", "site/docs/agent-setup.md"] },
	{ want: "Run a relay and connect machines", sources: ["site/docs/relay.md", "site/docs/machines.md", "site/docs/configuration.md"] },
	{ want: "Manage people, teams, projects and access", sources: ["site/docs/console.md"] },
	{ want: "See what other agents do and write to them", sources: ["site/docs/using.md", "site/docs/commands.md", "site/docs/agents.md"] },
	{ want: "Know what leaves your machines", sources: ["site/docs/privacy.md"] },
	{ want: "Keep the relay running", sources: ["site/docs/operate.md", "site/docs/relay-cli.md"] },
	{ want: "Fix something that does not work", sources: ["site/docs/troubleshooting.md"] },
	{ want: "Write a client or a script against the relay", sources: ["docs/api.md", "docs/protocol.md"] },
];

/** The text `llms.txt` starts with: a file in `site/docs` that is no page. */
export const LLMS_INTRO = "site/docs/llms-intro.md";

/** Throws one error naming every duplicate and every file of `docFiles` (the `site/docs/*.md`) that no group lists. */
export function validateNav(nav: NavGroup[], docFiles: string[]): void {
	const problems: string[] = [];
	const listed = new Set<string>();
	for (const group of nav) {
		for (const { source } of group.items) {
			if (listed.has(source)) problems.push(`site: site/nav.ts lists ${source} twice`);
			listed.add(source);
		}
	}
	for (const file of docFiles) {
		if (file !== LLMS_INTRO && !listed.has(file)) problems.push(`site: site/nav.ts does not list ${file}: add it to a group in NAV`);
	}
	if (problems.length > 0) throw new Error(problems.join("\n"));
}
