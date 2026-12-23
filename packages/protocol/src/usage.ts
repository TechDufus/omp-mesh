/**
 * What may be said about usage (docs/console.md, Metrics). Never text: tools and subagents are counted by these fixed
 * lists, since a tool, an MCP server or an agent named after a client would be text too.
 */
export const TOOL_KINDS = ["read", "search", "edit", "shell", "eval", "task", "web", "code", "forge", "session", "memory", "mcp", "other"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/** omp's built-in agents; every other one, which a person or a repository named, is `other`. */
export const AGENT_KINDS = ["task", "sonic", "scout", "reviewer", "security-reviewer", "other"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** omp's built-in tools by what they do (`tools/builtin-names.ts`). */
const TOOLS: ReadonlyMap<string, ToolKind> = new Map(
	Object.entries({
		read: ["read"],
		search: ["grep", "glob", "find", "ast_grep"],
		edit: ["edit", "write", "ast_edit"],
		shell: ["bash"],
		eval: ["eval"],
		task: ["task"],
		web: ["web_search"],
		code: ["lsp", "debug", "security_scan"],
		forge: ["github", "gitlab"],
		session: ["ask", "todo", "wait", "checkpoint", "rewind", "context_notes", "new_context", "yield", "goal", "think", "video_read"],
		memory: ["retain", "recall", "reflect", "memory_edit", "learn", "manage_skill"],
	} satisfies Partial<Record<ToolKind, string[]>>).flatMap(([kind, names]) => names.map(name => [name, kind as ToolKind])),
);

export function toolKind(name: string): ToolKind {
	return TOOLS.get(name) ?? (name.startsWith("mcp__") ? "mcp" : "other");
}

export function agentKind(name: string): AgentKind {
	return AGENT_KINDS.find(kind => kind === name) ?? "other";
}

/** A batch older than this is confirmed and not counted; whoever keeps batches drops them. */
export const USAGE_MAX_AGE_S = 30 * 24 * 60 * 60;
