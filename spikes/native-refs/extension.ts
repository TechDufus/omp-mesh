/**
 * Probe extension: registers fake remote peers the way omp-cloud's `plugin/src/cloud-agents.ts` does (a registry ref of
 * `kind: "sub"` under `Main` with a session shim), the "network" being this process. The driver steers it over a
 * loopback HTTP port and reads what omp did to the shim from a JSONL log.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import type { IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry, MAIN_AGENT_ID, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const LOG = process.env.PROBE_LOG!;
const log = (event: string, data: Record<string, unknown> = {}) => appendFileSync(LOG, `${JSON.stringify({ event, ...data })}\n`);

interface PeerSpec {
	id: string;
	status?: RegisterInput["status"];
	sessionFile?: string | null;
	messages?: unknown[];
	/** Adds the members `wait` reads of a peer that owes a reply; a minimal shim has none. */
	waitMembers?: boolean;
	/** What the shim's `isStreaming` answers, independent of the ref's status. */
	streaming?: boolean;
	throwText?: string;
	refuseBroadcast?: boolean;
}

const behaviour = new Map<string, Pick<PeerSpec, "throwText" | "refuseBroadcast">>();

/** A session shim; the proxy logs every member omp reads of it, and whether the shim has it. */
function shim(spec: PeerSpec) {
	const seen = new Set<string>();
	const members: Record<string, unknown> = {
		messages: spec.messages ?? [],
		isStreaming: spec.streaming ?? spec.status === "running",
		async deliverIrcMessage(msg: IrcMessage) {
			const b = behaviour.get(spec.id);
			log("deliver", { shim: spec.id, msg: { ...msg } });
			if (b?.throwText) throw new Error(b.throwText);
			if (b?.refuseBroadcast && msg.broadcast) throw new Error("remote peers do not take broadcasts");
			return "woken" as const;
		},
		async abort() {
			log("shim.abort", { shim: spec.id });
		},
		async dispose() {
			log("shim.dispose", { shim: spec.id });
		},
		...(spec.waitMembers
			? {
					runStartedAt: undefined,
					hasPendingWake: false,
					hasQueuedIrcFrom: () => false,
					waitForIrcReplies: async () => {},
					subscribeRunState: () => () => {},
				}
			: {}),
	};
	return new Proxy(members, {
		get(target, prop) {
			if (typeof prop === "string" && !seen.has(prop)) {
				seen.add(prop);
				log("member", { shim: spec.id, member: prop, provided: prop in target });
			}
			return target[prop as string];
		},
	});
}

/** The fields the driver's requests carry; which are set depends on the op. */
interface Body extends PeerSpec {
	from: string;
	body: string;
	broadcast?: boolean;
	deliverAs?: "nextTurn";
	maxTokens?: number;
	/** Leave the session's tool catalog on a side turn (omit `tools: false`). */
	toolCatalog?: boolean;
}

/** The part of the handler context the side-turn probe keeps: captured at `session_start`, used from the socket handler. */
interface SideContext {
	runEphemeralTurn?(options: { promptText: string; tools?: false; maxTokens?: number }): Promise<{ replyText: string }>;
}

let context: SideContext | undefined;

interface ProbeApi {
	on(event: string, handler: (event: { reason?: string }, ctx: SideContext) => void): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean },
		options: { triggerTurn: boolean; deliverAs?: "nextTurn" },
	): void;
}

/**
 * `irc/bus` is not a named export of coding-agent: whether a compiled omp serves it is part of the question, so it is
 * imported lazily (a static import would fail the whole extension load on such a host).
 */
async function loadBus(): Promise<{ bus?: IrcBusApi; error?: string }> {
	try {
		const mod = await import("@oh-my-pi/pi-coding-agent/irc/bus");
		return { bus: mod.IrcBus.global() };
	} catch (error) {
		return { error: String(error) };
	}
}

const ops: Record<string, (body: Body, pi: ProbeApi) => unknown> = {
	register(spec) {
		behaviour.set(spec.id, spec);
		const registry = AgentRegistry.global();
		registry.unregister(spec.id);
		registry.register({
			id: spec.id,
			displayName: spec.id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: shim(spec) as never,
			sessionFile: spec.sessionFile ?? null,
			status: spec.status ?? "idle",
		});
		return { ok: true };
	},
	unregister: ({ id }) => ({ ok: AgentRegistry.global().unregister(id) }),
	mode(spec) {
		behaviour.set(spec.id, spec);
		return { ok: true };
	},
	list: () =>
		AgentRegistry.global()
			.list()
			.map(r => ({ id: r.id, kind: r.kind, status: r.status, parentId: r.parentId, hasSession: r.session != null })),
	/** Inbound the way omp-cloud delivers: call the target session's own `deliverIrcMessage`. */
	async inbound({ from, body, broadcast }) {
		const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
		if (!main) return { error: "no Main session" };
		const msg: IrcMessage = { id: crypto.randomUUID(), from, to: MAIN_AGENT_ID, body, ts: Date.now(), ...(broadcast ? { broadcast } : {}) };
		try {
			return { outcome: await main.deliverIrcMessage(msg) };
		} catch (error) {
			return { error: String(error) };
		}
	},
	/** Inbound as an extension's own custom message, never asking for a turn. */
	notify({ body, deliverAs }, pi) {
		pi.sendMessage({ customType: "mesh:incoming", content: body, display: true }, { triggerTurn: false, deliverAs });
		return { outcome: "sent" };
	},
	/** Answers a remote question with a side turn, started outside any omp event handler. */
	async side({ body, maxTokens, toolCatalog }) {
		if (!context?.runEphemeralTurn) return { error: "no runEphemeralTurn on the captured context" };
		try {
			const { replyText } = await context.runEphemeralTurn({
				promptText: body,
				maxTokens,
				...(toolCatalog ? {} : { tools: false }),
			});
			return { replyText };
		} catch (error) {
			return { error: String(error) };
		}
	},
	/** Inbound through the bus, where the host serves it. */
	async busInbound({ from, body }) {
		const { bus, error } = await loadBus();
		if (!bus) return { error };
		return { receipt: await bus.send({ from, to: MAIN_AGENT_ID, body }) };
	},
};

export default function probeExtension(pi: ProbeApi) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const op = new URL(req.url).pathname.slice(1);
			try {
				// Loopback requests from this probe's own driver only.
				return Response.json(await ops[op]((await req.json()) as Body, pi));
			} catch (error) {
				return Response.json({ error: String(error) }, { status: 500 });
			}
		},
	});
	server.unref();
	writeFileSync(process.env.PROBE_PORT_FILE!, String(server.port));
	for (const name of ["session_start", "session_before_switch", "session_switch", "session_shutdown"]) {
		pi.on(name, (event, ctx) => {
			if (name === "session_start") context = ctx;
			log("pi", { name, reason: event.reason, refs: AgentRegistry.global().list().map(r => r.id) });
		});
	}
}
