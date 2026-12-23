/** Writes down every way omp shows an extension a model call, on whichever thread and agent it happens. */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { getBundledModels, getBundledProviders, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";

export default function usageProbe(pi: ExtensionAPI): void {
	const log = (ctx: ExtensionContext | undefined, event: string, more: object = {}) =>
		appendFileSync(process.env.USAGE_LOG!, `${JSON.stringify({ event, pid: process.pid, main: Bun.isMainThread, agent: ctx?.agent.kind, session: ctx?.sessionManager.getSessionId(), ...more })}\n`);
	const seen = new Set<string>();
	/** Every `model_usage` entry of this agent's own session file that was not written down yet. */
	const scan = (ctx: ExtensionContext, at: string) => {
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "model_usage" || seen.has(entry.id)) continue;
			seen.add(entry.id);
			log(ctx, "model_usage", { at, id: entry.id, purpose: entry.purpose, provider: entry.provider, model: entry.model, usage: entry.usage, stopReason: entry.stopReason });
		}
	};
	for (const name of ["session_start", "session_switch", "session_branch", "session_compact", "session_shutdown", "session_tree", "agent_start", "turn_end"] as const) {
		pi.on(name as "session_start", (_event, ctx) => {
			log(ctx, name, { entries: ctx.sessionManager.getEntries().length });
			scan(ctx, name);
		});
	}
	pi.on("agent_end", (event, ctx) => {
		log(ctx, "agent_end", { willContinue: event.willContinue, awaitingAsyncWork: event.awaitingAsyncWork });
		scan(ctx, "agent_end");
	});
	pi.on("message_end", (event, ctx) => {
		const { message } = event;
		if (message.role !== "assistant") return;
		log(ctx, "message_end", { provider: message.provider, model: message.model, usage: message.usage, stopReason: message.stopReason });
	});
	pi.on("input", (event, ctx) => log(ctx, "input", { source: event.source, start: event.text.slice(0, 24) }));
	pi.on("tool_call", (event, ctx) => log(ctx, "tool_call", { tool: event.toolName }));
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName === "task") log(ctx, "task_result", { details: event.details });
	});
	pi.registerCommand("probe-side", {
		handler: async (_args, ctx) => {
			const result = await ctx.runEphemeralTurn!({ promptText: "SIDEQ from the probe", tools: false });
			log(ctx, "side_result", { usage: result.assistantMessage.usage });
			scan(ctx, "side");
		},
	});
	pi.registerCommand("probe-scan", { handler: async (_args, ctx) => scan(ctx, "command") });
	pi.registerCommand("probe-catalog", {
		handler: async (_args, ctx) => {
			const providers = getBundledProviders();
			const models = ["fake-model", "priced-model"].map(id => {
				const model = ctx.modelRegistry.find("fake", id);
				return { id, cost: model?.cost, status: model && getModelPricingStatus(model) };
			});
			log(ctx, "catalog", { providers: providers.length, anthropic: getBundledModels("anthropic").length, models });
		},
	});
}
