import { afterEach, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Model, OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type PeerPolicyBlock, peerPolicyBlock, watchPeerPolicy } from "../src/peer-policy";

const spec = {
	id: "chat", name: "Chat", baseUrl: "https://example.invalid", reasoning: true, contextWindow: 32000, maxTokens: 2048,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const chat = (provider: string, compat?: OpenAICompat) => buildModel({ ...spec, api: "openai-completions", provider, input: ["text"], compat });
const codex = buildModel({ ...spec, api: "openai-codex-responses", provider: "openai-codex", input: ["text"], supportsComputerUse: true });
const hosted = { tools: [{ type: "file_search", vector_store_ids: ["other-project"] }] };

function open(model: Model, others: Model[] = []) {
	const settings = Settings.isolated();
	const events = new Set<AgentSessionEventListener>();
	const catalog = new Set<() => void>();
	const models = [model, ...others];
	const sessionManager = { getSessionId: () => "one", getLastModelChangeRole: () => undefined };
	const session = {
		model, settings, sessionManager,
		modelRegistry: {
			find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
			hasProvider: (provider: string) => models.some(m => m.provider === provider),
			onCatalogLanded: (listener: () => void) => { catalog.add(listener); return () => catalog.delete(listener); },
		},
		subscribe: (listener: AgentSessionEventListener) => { events.add(listener); return () => events.delete(listener); },
	};
	AgentRegistry.global().register({ id: MAIN_AGENT_ID, displayName: MAIN_AGENT_ID, kind: "main", session: session as unknown as AgentSessionHandle, status: "running" });
	const ctx = { model, sessionManager } as unknown as ExtensionContext;
	return { ctx, session, settings, events, catalog, models };
}

afterEach(() => { AgentRegistry.global().unregister(MAIN_AGENT_ID); });

test("neither an absent main session nor a different conversation can vouch for this one", () => {
	const { ctx, session } = open(codex);
	expect(peerPolicyBlock(ctx)).toBeUndefined();
	session.sessionManager = { ...session.sessionManager, getSessionId: () => "other" };
	expect(peerPolicyBlock(ctx)).toBe("unavailable");
	AgentRegistry.global().unregister(MAIN_AGENT_ID);
	expect(peerPolicyBlock(ctx)).toBe("unavailable");
});

test("short-lived memory and auto-learn changes cannot slip between eligibility checks; disposing stops observation", () => {
	const { ctx, settings } = open(codex);
	const blocked: PeerPolicyBlock[] = [];
	const stop = watchPeerPolicy(ctx, reason => blocked.push(reason));
	for (const backend of ["local", "hindsight", "mnemopi", "sharpshooter"] as const) {
		cfgMemoryBackend.override(settings, backend);
		expect(peerPolicyBlock(ctx)).toBe("memory");
		cfgMemoryBackend.override(settings, "off");
		expect(blocked.splice(0)).toEqual(["memory"]);
	}
	cfgAutolearnEnabled.override(settings, true);
	expect(peerPolicyBlock(ctx)).toBe("memory");
	cfgAutolearnEnabled.override(settings, false);
	expect(blocked.splice(0)).toEqual(["memory"]);
	stop();
	cfgMemoryBackend.override(settings, "local");
	expect(blocked).toEqual([]);
});

test("unrecognized provider names and generation controls are fine; a model switch must check the new request body, not ctx.model", () => {
	const { ctx, session, events } = open(chat("local", { extraBody: { temperature: 0.4 }, whenThinking: { extraBody: { thinking: { type: "enabled" } } } }));
	expect(peerPolicyBlock(ctx)).toBeUndefined();
	const blocked: PeerPolicyBlock[] = [];
	const stop = watchPeerPolicy(ctx, reason => blocked.push(reason));
	session.model = chat("local", { extraBody: hosted });
	for (const listener of events) listener({ type: "model_changed" });
	expect(blocked).toEqual(["provider"]);
	stop();
	session.model = chat("local", { extraBody: { messages: [{ role: "user", content: "unrelated" }] } });
	expect(peerPolicyBlock(ctx)).toBe("provider");
});

test("only reachable retry routes matter, including a wildcard, another chain, and its thinking-only overrides", () => {
	const { ctx, settings, models, catalog } = open(codex, [chat("second"), chat("third"), chat("unused", { extraBody: hosted })]);
	cfgRetryFallbackChains.override(settings, { "openai-codex/*": ["second/*"], "second/chat": ["third/chat"], "third/chat": ["openai-codex/chat"], "unused/chat": ["unused/other"] });
	expect(peerPolicyBlock(ctx)).toBeUndefined();
	const blocked: PeerPolicyBlock[] = [];
	const stop = watchPeerPolicy(ctx, reason => blocked.push(reason));
	models[2] = chat("third", { whenThinking: { extraBody: hosted } });
	for (const listener of catalog) listener();
	expect(blocked).toEqual(["provider"]);
	stop();
});

test("an unresolved fallback matters only when switched on, even during a conversation", () => {
	const { ctx, settings } = open(codex);
	cfgRetryModelFallback.override(settings, false);
	cfgRetryFallbackChains.override(settings, { default: ["other/chat"] });
	expect(peerPolicyBlock(ctx)).toBeUndefined();
	const blocked: PeerPolicyBlock[] = [];
	const stop = watchPeerPolicy(ctx, reason => blocked.push(reason));
	cfgRetryModelFallback.override(settings, true);
	expect(blocked).toEqual(["unavailable"]);
	stop();
});
