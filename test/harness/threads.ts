/** A second extension for tests that must know on which thread a subagent ran: omp says it nowhere else. */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

export default function threads(pi: ExtensionAPI): void {
	const file = process.env.THREAD_LOG;
	if (!file) return;
	pi.on("tool_call", (event, ctx) => {
		if (ctx.agent.kind === "sub") appendFileSync(file, `${JSON.stringify({ agent: ctx.agent.id, worker: !Bun.isMainThread, tool: event.toolName })}\n`);
	});
}
