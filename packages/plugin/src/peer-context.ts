import type { ContextEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { parseAddress } from "@omp-mesh/protocol";

type Message = ContextEvent["messages"][number];

/**
 * omp 19.8.9 prepares a new IRC turn's context *before* emitting its input messages (agent-loop.ts:1563–1587,
 * 1628–1631; agent.ts:2196–2199,2497–2509). A prompt taking that wake along instead has already committed it
 * (agent-session.ts:2374–2379,12271; irc-bridge.ts:338–346; agent.ts:1502–1525). Require an IRC-only addition
 * to the live history. Neither a later steer nor a replay of the committed record is a standalone wake.
 */
export function standaloneWake({ messages }: ContextEvent, history: readonly Message[], id: string): boolean {
	let found = false;
	for (let i = history.length; i < messages.length; i++) {
		const message = messages[i];
		if (message.role !== "custom" || message.customType !== "irc:incoming" || message.attribution !== "agent") return false;
		if (direct(message) && message.details.id === id) found = true;
	}
	return found && !history.some(message => direct(message) && message.details.id === id);
}

/**
 * Only direct project mail sets the IRC display label to its verified conversation address. omp 19.8.9 keeps both
 * in the record (session/irc-bridge.ts:289–301), so even a resumed conversation needs neither a live roster nor a
 * guess from message text. Keep omp's escaped envelope and agent attribution (session/messages.ts:1311–1334).
 */
function direct(message: Message): message is Message & { role: "custom"; details: { id: string; from: string } } {
	if (message.role !== "custom" || message.customType !== "irc:incoming" || message.attribution !== "agent") return false;
	const { details } = message;
	if (!details || typeof details !== "object" || !("id" in details) || !("from" in details) || !("fromLabel" in details)) return false;
	const { id, from, fromLabel } = details;
	return typeof id === "string" && typeof from === "string" && fromLabel === from && parseAddress(from)?.kind === "conversation";
}

export function projectMailContext({ messages }: ContextEvent, withheld?: ReadonlySet<string>) {
	let projected: ContextEvent["messages"] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (direct(message)) {
			const { content, details: { id, from } } = message;
			if (withheld?.has(id)) {
				projected ??= messages.slice(0, i);
				continue;
			}
			// prompts/system/irc-incoming.md:8. Match only the final sentence against the closing harness tag, never a quote.
			const end = "\n</irc>";
			const progress = ` An acknowledgement or progress note before the real answer goes to \`agent://${from}?progress\`, so \`${from}\` keeps waiting for the answer.${end}`;
			if (typeof content === "string" && content.endsWith(progress)) {
				projected ??= messages.slice(0, i);
				projected.push({ ...message, content: content.slice(0, -progress.length) + end });
				continue;
			}
		}
		projected?.push(message);
	}
	return projected ? { messages: projected } : undefined;
}
