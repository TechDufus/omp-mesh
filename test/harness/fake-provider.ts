/**
 * Deterministic model stand-in that records every request (the only way to see what the model sees). It speaks chat
 * completions; `/responses` and Anthropic `/messages` serve the role probe.
 *
 * The newest user message holding a `SCRIPT:<json>` line drives it: the n-th request after it calls the n-th `[tool, args]`
 * pair; once the script is spent, and for any other input, it replies `ACK`. A newest message holding `SIDEQ` and no
 * script is answered `SIDE-ANSWER`, one holding `JUST-NEWS` is answered `NOTED`; one holding `STALL:<ms>` and no script
 * streams `MAIN-START`, waits, then `MAIN-END` (chat completions only). What another agent asks with `SIDEQ` or `STALL` is
 * answered as an agent does, with a `write` to it; its `COUNT:<n>:<last>` with the next number, up to the last. Of a
 * prompt that sets a message apart between two `----------` lines, as the probes' side turns do, only that message
 * counts, not what is quoted ahead of it.
 *
 * Every chat completion reports usage of its own, recorded on the request as `served`, so that a call counted twice or
 * not at all shows in the sums. A newest message holding `FAULT:<kind>:<tag>` fails the first request with that tag:
 * `http` answers 529, `cut` reports usage and then an error in the stream, `empty` ends a reply that holds nothing.
 */
export interface ChatMessage {
	role: string;
	content?: unknown;
	tool_calls?: { id: string; function: { name: string; arguments: string } }[];
	tool_call_id?: string;
}

export interface Captured {
	at: number;
	messages: ChatMessage[];
	tools?: { type?: string; function?: { name: string } }[];
	tool_choice?: unknown;
	max_tokens?: number;
	max_completion_tokens?: number;
	/** The tokens the reply to this request reported, as omp is to count them. */
	served?: { input: number; output: number; cacheRead: number };
}

const CACHED = 3;
const FAULT = /FAULT:(http|cut|empty):(\w+)/;

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	// omp sends its `<system-reminder>` as a separate part ahead of the first prompt.
	return content.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/** Also in a teammate's message, whose lines the plugin quotes. */
const SCRIPT = /^(?:> )?SCRIPT:(\[.*\])$/m;
/** Who sent a peer message, in omp's words around it. */
const SENDER = /Incoming IRC message from agent `([^`]+)`/;

/** A chat `tool` message, or an Anthropic `user` message carrying a `tool_result` block. */
const isToolResult = (m: ChatMessage) => m.role === "tool" || (Array.isArray(m.content) && m.content.some(p => p?.type === "tool_result"));

function scriptedStep(messages: ChatMessage[]): [string, object] | undefined {
	const start = messages.findLastIndex(m => m.role === "user" && SCRIPT.test(textOf(m.content)));
	if (start < 0) return undefined;
	// omp breaks up what looks like a header of its edit tool wherever a prompt has one.
	const script = SCRIPT.exec(textOf(messages[start].content))![1].replaceAll("@@\u200b:", "@@:");
	const steps = JSON.parse(script) as [string, object][];
	return steps[messages.slice(start + 1).filter(isToolResult).length];
}

/** Server-sent events named by their `type`, as the Responses and Messages APIs stream. */
const sse = (events: ({ type: string } & Record<string, unknown>)[]) =>
	new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

/** One `ACK` in the Responses API's event stream. */
function responsesReply(): Response {
	const item = { type: "message", id: "m1", role: "assistant" };
	const part = { item_id: "m1", output_index: 0, content_index: 0 };
	const done = { ...item, status: "completed", content: [{ type: "output_text", text: "ACK", annotations: [] }] };
	const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
	return sse([
		{ type: "response.created", response: { id: "r1", status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", ...part, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", ...part, delta: "ACK" },
		{ type: "response.output_item.done", output_index: 0, item: done },
		{ type: "response.completed", response: { id: "r1", status: "completed", output: [done], usage } },
	]);
}

function anthropicReply(step: [string, object] | undefined, id: string): Response {
	const block = step ? { type: "tool_use", id, name: step[0], input: {} } : { type: "text", text: "" };
	const delta = step ? { type: "input_json_delta", partial_json: JSON.stringify(step[1]) } : { type: "text_delta", text: "ACK" };
	const usage = { input_tokens: 10, output_tokens: 2 };
	return sse([
		{ type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "fake-model", content: [], stop_reason: null, usage } },
		{ type: "content_block_start", index: 0, content_block: block },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: step ? "tool_use" : "end_turn" }, usage },
		{ type: "message_stop" },
	]);
}

export function startFakeProvider() {
	const requests: Captured[] = [];
	let calls = 0;
	const faulted = new Set<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const { pathname } = new URL(req.url);
			if (pathname.endsWith("/responses")) {
				const { input } = (await req.json()) as { input: Partial<ChatMessage>[] };
				requests.push({ at: Date.now(), messages: input.filter((item): item is ChatMessage => typeof item.role === "string") });
				return responsesReply();
			}
			if (pathname.endsWith("/messages")) {
				const { messages } = (await req.json()) as { messages: ChatMessage[] };
				requests.push({ at: Date.now(), messages });
				return anthropicReply(scriptedStep(messages), `toolu_${++calls}`);
			}
			if (!pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			const body = (await req.json()) as Omit<Captured, "at">;
			const { messages } = body;
			const captured: Captured = { ...body, at: Date.now() };
			requests.push(captured);
			const serial = requests.length;
			const usage = { prompt_tokens: 100 + serial, completion_tokens: 2, total_tokens: 102 + serial, prompt_tokens_details: { cached_tokens: CACHED } };
			const served = { input: usage.prompt_tokens - CACHED, output: usage.completion_tokens, cacheRead: CACHED };

			const whole = textOf(messages.at(-1)?.content);
			const parts = whole.split(/^----------$/m);
			const newest = parts.length > 2 ? parts.slice(1, -1).join("\n").trim() : whole;
			const scripted = SCRIPT.test(newest);
			const side = newest.includes("SIDEQ") && !scripted;
			const stall = !scripted && /STALL:(\d+)/.exec(newest);
			const [, count, last] = (!scripted && /COUNT:(\d+):(\d+)/.exec(newest)) || [];
			const counts = Number(count) < Number(last);
			const asker = (side || stall || counts) && body.tools?.length ? SENDER.exec(newest)?.[1] : undefined;
			const content = side ? "SIDE-ANSWER" : stall ? "MAIN-END" : `COUNT:${Number(count) + 1}:${last}`;
			const reply: [string, object] | undefined = asker ? ["write", { path: `agent://${asker}`, content }] : undefined;
			const step = reply ?? (side || stall ? undefined : scriptedStep(messages));
			let fault = FAULT.exec(newest) ?? undefined;
			if (fault && faulted.has(fault[2])) fault = undefined;
			if (fault) faulted.add(fault[2]);
			if (fault?.[1] === "http") return Response.json({ error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529, headers: { "retry-after": "0" } });
			captured.served = served;
			const delta = step
				? { role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
				: { role: "assistant", content: side ? "SIDE-ANSWER" : newest.includes("JUST-NEWS") ? "NOTED" : newest.includes("\n## Goal") ? "## Goal\nCarry on.\n" : "ACK" };
			const chunk = (choice: object, extra: object = {}) =>
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "fake-model", choices: [{ index: 0, finish_reason: null, ...choice }], ...extra })}\n\n`;
			const end = chunk({ delta: {}, finish_reason: step ? "tool_calls" : "stop" }, { usage }) + "data: [DONE]\n\n";
			const headers = { "content-type": "text/event-stream" };
			if (fault?.[1] === "empty") return new Response(chunk({ delta: { role: "assistant", content: "" } }) + end, { headers });
			if (fault?.[1] === "cut") {
				const failed = `data: ${JSON.stringify({ error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`;
				return new Response(chunk({ delta: { role: "assistant", content: "CUT" } }, { usage }) + failed, { headers });
			}
			if (!stall) return new Response(chunk({ delta }) + end, { headers });
			const slow = new ReadableStream({
				async start(controller) {
					controller.enqueue(chunk({ delta: { role: "assistant", content: "MAIN-START " } }));
					await Bun.sleep(Number(stall[1]));
					controller.enqueue(chunk({ delta: reply ? delta : { content: "MAIN-END" } }) + end);
					controller.close();
				},
			});
			return new Response(slow, { headers });
		},
	});
	return { requests, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
