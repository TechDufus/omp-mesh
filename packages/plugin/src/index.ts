import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { HEARTBEAT_MS } from "@omp-mesh/protocol";
import { registerCommands } from "./commands";
import { editTargets, mentionReason, readReason, readsNothing, recalls } from "./hold";
import { LATE, within } from "./late";
import { localTargets } from "./local";
import { Mesh } from "./mesh";
import { BATCH_MS } from "./numbers";
import { rosterJson, rosterText } from "./wording";

const LOADED = Symbol.for("omp-mesh.loaded");
/** omp blocks a call whose `tool_call` hook takes 30 s, whatever the call is: the checks give up on their own before that. */
const CHECK_MS = 20_000;
const NOT_CHECKED = "omp-mesh: it could not be told in time which relay this conversation belongs to, so nothing is written to another agent. Answer what omp-mesh asks on the screen, or try again.";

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
	pi.on("session_before_switch", main(() => mesh.noteChanges()));
	pi.on("session_before_branch", async (event, ctx) => {
		// omp gives up on a `/btw` when something is written to the session meanwhile.
		if (ctx.agent.kind === "main" && event.reason !== "btw") mesh.noteChanges();
	});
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
	pi.on("message_end", (event, ctx) => {
		// Not only at the end of the turn: when omp closes during one, there is nowhere left to count to.
		if (event.message.role === "assistant") meter.scan(ctx);
		meter.reply(ctx, event.message);
	});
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
		const { toolName } = event;
		const input: Record<string, unknown> = { ...event.input };
		const sends = writtenTo(toolName, input) !== undefined || localTargets(toolName, input) !== undefined;
		// What neither writes to another agent nor reads anything has nothing to wait for.
		if (sends || !readsNothing(toolName)) {
			const ready = mesh.ready;
			// Not cancelled when it takes too long: what it finds later still marks the conversation.
			const refused = await within(
				ready.then(() => check(mesh, toolName, input, ctx.cwd, ready)),
				CHECK_MS,
			);
			if (refused === LATE) {
				if (sends) return { block: true, reason: NOT_CHECKED };
				// Too long to tell counts as outside the relay, as too much to look through does.
				mesh.hold({ kind: "unknown", what: `it took too long to tell what a ${toolName} call reads` });
			} else if (refused) return { block: true, reason: refused };
		}
		mesh.alias(input);
		mesh.meter.tool(toolName);
		if (ctx.agent.kind === "main") {
			// Subagents may be in several checkouts at once: where the main agent works is what the conversation works on.
			mesh.worksOn(filesOf(toolName, input), ctx.cwd);
			mesh.toolStarted(event.toolCallId, event.toolName);
		}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		const main = ctx.agent.kind === "main";
		// omp drops what is said beside a call that is not one of a reply: one made in a cell, by the agent or its person.
		// It has no event for those, but one for a reply's calls may come later than this: a slow extension holds it up.
		const heard = AgentRegistry.global().get(ctx.agent.id)?.session?.agent.state.pendingToolCalls.has(event.toolCallId) ?? false;
		const files = changedBy(event);
		let facts = files.length > 0 ? await mesh.changedFiles(files, ctx.cwd, main || !heard) : undefined;
		if (main) {
			mesh.toolEnded(event.toolCallId);
			// What became of a message reaches the run that waits for it at its next step.
			if (heard) facts = mesh.takeFacts();
		}
		const result = replaced(mesh, event, main);
		return result || facts ? { ...result, ...(facts ? { additionalContext: facts } : {}) } : undefined;
	});
}

/** The files an `edit` or `write` names. */
function filesOf(toolName: string, input: Record<string, unknown>): string[] {
	if (toolName === "edit") return editTargets(input);
	return toolName === "write" && typeof input.path === "string" ? [input.path] : [];
}

/** The files a call changed. omp may apply an `edit` in part, says so of each file, and calls the whole failed in some of its modes only. */
function changedBy(event: ToolResultEvent): string[] {
	// Another extension may bring an `edit` of its own, with other details or none.
	const { diff, perFileResults }: Partial<EditToolDetails> = event.toolName === "edit" && typeof event.details === "object" ? (event.details ?? {}) : {};
	if (!Array.isArray(perFileResults)) return event.isError && !diff ? [] : filesOf(event.toolName, event.input);
	return perFileResults.filter(file => file.diff || !(event.isError || file.isError)).flatMap(({ path, sourcePath }) => (sourcePath ? [sourcePath, path] : [path]));
}

/** Why the call may not be made. Marks the conversation that made it when it reads something outside the relay. */
async function check(mesh: Mesh, toolName: string, input: Record<string, unknown>, cwd: string, ready: Promise<void>): Promise<string | undefined> {
	const address = writtenTo(toolName, input);
	const refused = localRefusal(mesh, toolName, input) ?? (address === undefined ? undefined : mesh.writeRefusal(address));
	if (refused) return refused;
	const scope = mesh.holdScope(cwd);
	// A hold of an unknown kind already says all that a further one could.
	if (!scope || mesh.record.held?.kind === "unknown") return undefined;
	const reason = await readReason(toolName, input, { ...scope, memoryIsLocal: recalls(toolName) && (await mesh.memoryIsLocal()) });
	// A conversation opened meanwhile did not make this call.
	if (reason && mesh.ready === ready) mesh.hold(reason);
	return undefined;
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
	const reworded = (text: string) => ({ content: event.content.map((one, at) => (at === last ? { ...part, text } : one)) });
	if (event.toolName === "write") {
		const address = path.slice("agent://".length).split("?", 1)[0];
		// omp can only say "Delivered", and its card "woken"; whether it is stored, waits or was sent is what the agent needs to go on.
		const sent = part.text.includes(`Delivered to ${address}.`) ? mesh.takeSent(address) : undefined;
		return sent && { ...reworded(sent.text), details: { ...(event.details as object), receipts: [{ to: address, outcome: sent.outcome }] } };
	}
	const roster = event.toolName === "read" && /^agent:\/\/peers(?=$|[?:])/.test(path) ? mesh.roster() : undefined;
	if (!roster) return undefined;
	const text = path.includes("json") ? withJson(part.text, rosterJson(roster)) : `${part.text.replace(SAME_AGAIN, "")}\n\n${rosterText(roster, mesh.work(), item => mesh.known(item))}`;
	return text === undefined ? undefined : reworded(text);
}

/** The address a `write` sends to. */
function writtenTo(toolName: string, input: Record<string, unknown>): string | undefined {
	const path = toolName === "write" && typeof input.path === "string" ? input.path : "";
	return path.startsWith("agent://") ? path.slice("agent://".length).split("?", 1)[0] : undefined;
}

/** From the third identical result on omp ends it with this remark, and it knows nothing of what is added here. */
const SAME_AGAIN = /\n\n\[You have received this identical output [^\n]*\]$/;

function withJson(text: string, more: object[]): string | undefined {
	try {
		// The same remark, after a blank line.
		const list: unknown = JSON.parse(text.split("\n\n", 1)[0]);
		return Array.isArray(list) ? JSON.stringify([...list, ...more]) : undefined;
	} catch {
		return undefined;
	}
}

/** Keeps sessions of different relays from passing text to each other through omp's local messages. */
function localRefusal(mesh: Mesh, toolName: string, input: Record<string, unknown>): string | undefined {
	const targets = localTargets(toolName, input);
	if (!targets) return undefined;
	const own = mesh.record;
	if (targets.unclear && own.relay) return "omp-mesh: this writes to another omp session that cannot be told from the command. Name it: agent://<pid>.";
	for (const pid of targets.pids) {
		// A session without the plugin has no relay either.
		const relay = mesh.locals.get(pid)?.relay ?? null;
		if (relay !== own.relay) return `omp-mesh: session ${pid} does not belong to the same relay as this one, so they do not message each other.`;
	}
	return undefined;
}
