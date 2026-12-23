import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { HEARTBEAT_MS } from "@omp-mesh/protocol";
import { registerCommands } from "./commands";
import { gateReason } from "./gate";
import { editTargets, mentionReason, readReason } from "./hold";
import { localTargets } from "./local";
import { Mesh } from "./mesh";
import { BATCH_MS } from "./numbers";
import { rosterJson, rosterText } from "./wording";

const LOADED = Symbol.for("omp-mesh.loaded");

export default function ompMesh(pi: ExtensionAPI): void {
	// omp loads an extension once per agent, and again on a reload; the mesh belongs to the process.
	const shared = globalThis as { [LOADED]?: Mesh };
	const mesh = (shared[LOADED] ??= new Mesh(getAgentDir()));

	// Ahead of everything else: a session's calls are looked at before the conversation is bound anew or closed.
	numbers(pi, mesh);
	guard(pi, mesh);
	registerCommands(pi, mesh);

	const main = (handler: (ctx: ExtensionContext) => void | Promise<void>) => async (_event: unknown, ctx: ExtensionContext) => {
		if (ctx.agent.kind === "main") await handler(ctx);
	};
	pi.on(
		"session_start",
		main(ctx => {
			mesh.bind(pi, ctx);
			ctx.setInterval(() => mesh.heartbeat(), HEARTBEAT_MS);
		}),
	);
	pi.on("session_switch", async (event, ctx) => {
		if (ctx.agent.kind === "main") mesh.bind(pi, ctx, { left: event.reason === "new" ? "retire" : "bye" });
	});
	pi.on("session_branch", main(ctx => mesh.bind(pi, ctx)));
	pi.on("session_shutdown", main(() => mesh.close("bye")));
	pi.on("session_tree", main(() => mesh.changed()));
	pi.on("session_clear", main(() => mesh.changed()));
	pi.on(
		"agent_start",
		main(() => {
			mesh.runStarted();
			return mesh.changed();
		}),
	);
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main") return undefined;
		mesh.runEnded(event.willContinue === true);
		return mesh.changed();
	});
	pi.on("turn_start", main(() => mesh.stepStarted()));
	pi.on("message_end", main(() => mesh.changed()));
	// Awaited before every model call: the last moment to stop a run that no person asked for.
	pi.on("context", (event, ctx) => {
		if (ctx.agent.kind === "main" && mesh.startedByStranded(event.messages)) ctx.abort();
	});

	pi.on("input", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.source === "extension") return;
		await mesh.ready;
		const scope = mesh.holdScope(ctx.cwd);
		if (scope) {
			const reason = await mentionReason(event.text, scope);
			if (reason) mesh.hold(reason);
		}
		// Commands start no run, so nothing may be handed over on them.
		if (!/^\s*[/!$]/.test(event.text)) await mesh.typed();
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return undefined;
		const news = mesh.news();
		return news ? { message: { customType: "omp-mesh:news", content: news, display: false } } : undefined;
	});
}

/** What every agent of this process does, counted. Never anything of what it says. */
function numbers(pi: ExtensionAPI, mesh: Mesh): void {
	const { meter } = mesh;
	pi.on("message_end", (event, ctx) => meter.reply(ctx, event.message));
	pi.on("turn_end", (_event, ctx) => {
		meter.scan(ctx);
		// Only the main thread has a timer that does this.
		if (!Bun.isMainThread) meter.tally.freeze(BATCH_MS);
	});
	pi.on("agent_end", (_event, ctx) => {
		meter.scan(ctx);
		if (!Bun.isMainThread) meter.tally.freeze();
	});
	pi.on("session_compact", (_event, ctx) => meter.scan(ctx));
	pi.on("session_before_switch", (_event, ctx) => meter.scan(ctx));
	pi.on("session_before_branch", (_event, ctx) => meter.scan(ctx));
	pi.on("session_switch", (_event, ctx) => meter.baseline(ctx));
	pi.on("session_branch", (_event, ctx) => meter.baseline(ctx));
	pi.on("session_start", (_event, ctx) => {
		meter.baseline(ctx);
		if (ctx.agent.kind === "sub") meter.subagent(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		meter.scan(ctx);
		if (!Bun.isMainThread) meter.tally.freeze();
	});
}

/** The checks around every tool call of every agent in this process. omp blocks the call when one of them fails. */
function guard(pi: ExtensionAPI, mesh: Mesh): void {
	pi.on("tool_call", async (event, ctx) => {
		if (!Bun.isMainThread) mesh.follow();
		await mesh.ready;
		const input: Record<string, unknown> = { ...event.input };
		const refused = (await localRefusal(mesh, event.toolName, input, ctx)) ?? writeRefusal(mesh, event.toolName, input);
		if (refused) return { block: true, reason: refused };
		mesh.alias(input);
		const scope = mesh.holdScope(ctx.cwd);
		if (scope) {
			const reason = await readReason(event.toolName, input, { ...scope, memoryIsLocal: await mesh.memoryIsLocal() });
			if (reason) mesh.hold(reason);
		}
		if (mesh.record.mesh) {
			const what = gateReason(event.toolName, input);
			if (what && !(await mesh.confirmGate(what, describe(event.toolName, input), ctx))) {
				mesh.meter.gated();
				return { block: true, reason: `This ${what}. A message from the mesh is part of this conversation, so its person has to allow it, and did not.` };
			}
		}
		mesh.meter.tool(event.toolName);
		if (ctx.agent.kind === "main") {
			// Subagents may be in several checkouts at once: where the main agent works is what the conversation works on.
			if (event.toolName === "edit") mesh.worksOn(editTargets(input), ctx.cwd);
			else if (event.toolName === "write" && typeof input.path === "string") mesh.worksOn([input.path], ctx.cwd);
			mesh.toolStarted(event.toolCallId, event.toolName);
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		let facts: string | undefined;
		if (ctx.agent.kind === "main") {
			mesh.toolEnded(event.toolCallId);
			// What became of a message reaches the run that waits for it at its next step.
			facts = mesh.takeFacts();
		}
		const result = replaced(mesh, event, ctx.agent.kind === "main");
		return result || facts ? { ...result, ...(facts ? { additionalContext: facts } : {}) } : undefined;
	});
}

/** A result that omp words for its own agents, saying of a teammate what it cannot know. */
function replaced(mesh: Mesh, event: ToolResultEvent, main: boolean): Pick<ToolResultEvent, "content"> & { details?: object } | undefined {
	const path = typeof event.input.path === "string" ? event.input.path : "";
	const last = event.content.findLastIndex(part => part.type === "text");
	const part = event.content[last];
	if (part?.type !== "text") return undefined;
	const remote = event.toolName === "read" ? mesh.remoteRead(path, main) : undefined;
	// The person's card draws `details.displayContent` where there is one, so omp's details go too.
	if (remote) return { content: [{ type: "text", text: remote }], details: {} };
	if (event.isError || !path.startsWith("agent://")) return undefined;
	let text: string | undefined;
	if (event.toolName === "write") {
		const address = path.slice("agent://".length).split("?", 1)[0];
		// omp can only say "Delivered"; whether it is stored, waits or was sent is what the agent needs to go on.
		if (part.text.includes(`Delivered to ${address}.`)) text = mesh.takeSentText(address);
	} else if (event.toolName === "read" && /^agent:\/\/peers(?=$|[?:])/.test(path)) {
		const roster = mesh.roster();
		if (roster) text = path.includes("json") ? withJson(part.text, rosterJson(roster)) : `${part.text}\n\n${rosterText(roster)}`;
	}
	return text === undefined ? undefined : { content: event.content.map((one, at) => (at === last ? { ...part, text } : one)) };
}

function writeRefusal(mesh: Mesh, toolName: string, input: Record<string, unknown>): string | undefined {
	const path = toolName === "write" && typeof input.path === "string" ? input.path : "";
	return path.startsWith("agent://") ? mesh.writeRefusal(path.slice("agent://".length).split("?", 1)[0]) : undefined;
}

function withJson(text: string, more: object[]): string | undefined {
	try {
		const list: unknown = JSON.parse(text);
		return Array.isArray(list) ? JSON.stringify([...list, ...more]) : undefined;
	} catch {
		return undefined;
	}
}

/** Keeps sessions of different relays from passing text to each other through omp's local messages. */
async function localRefusal(mesh: Mesh, toolName: string, input: Record<string, unknown>, ctx: ExtensionContext): Promise<string | undefined> {
	const targets = localTargets(toolName, input);
	if (!targets) return undefined;
	const own = mesh.record;
	if (targets.unclear && own.relay) return "omp-mesh: this writes to another omp session that cannot be told from the command. Name it: agent://<pid>.";
	for (const pid of targets.pids) {
		// A session without the plugin has no relay either.
		const relay = mesh.locals.get(pid)?.relay ?? null;
		if (relay !== own.relay) return `omp-mesh: session ${pid} does not belong to the same relay as this one, so they do not message each other.`;
	}
	if (own.held && targets.pids.length > 0 && !(await mesh.release(targets.pids.map(pid => `the local session ${pid}`).join(", "), describe(toolName, input), ctx))) {
		return "omp-mesh: this conversation has read something from outside its relay, and its person did not approve the message.";
	}
	return undefined;
}

/** A call as the person is shown it: whole, so that they approve what runs. */
function describe(toolName: string, input: Record<string, unknown>): string {
	const [only] = ["command", "code"].flatMap(key => (typeof input[key] === "string" ? [input[key]] : []));
	return `${toolName}: ${only ?? JSON.stringify(input, null, 2)}`;
}
