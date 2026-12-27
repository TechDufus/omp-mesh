import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { findRetryFallbackCandidates, formatRetryFallbackSelector, getRetryFallbackChains, resolveRetryFallbackChainKey } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { mainSession } from "./peers";

export type PeerPolicyBlock = "memory" | "provider" | "unavailable";
type Model = NonNullable<ExtensionContext["model"]>;

/** The registered session is live; an event's ctx.model is only a snapshot. Never use another conversation's settings. */
function current(ctx: ExtensionContext): AgentSession | undefined {
	const session = mainSession();
	if (!session || !isLocalAgentSession(session) || session.sessionManager?.getSessionId() !== ctx.sessionManager.getSessionId()) return;
	if (!session.settings?.onEffectiveChange || !session.subscribe || !session.modelRegistry?.onCatalogLanded) return;
	return session;
}

// omp 19.8.9 builds Codex declarations from the local tools, including client-executed video and computer calls
// (pi-ai/providers/openai-codex-responses.ts:4729). Chat Completions also starts there, but overlays arbitrary
// extraBody fields *afterwards* (openai-completions.ts:2384,2523; openai-shared.ts:984). Permit generation knobs,
// not a second source of tools, messages, remote files or conversation state. Check the thinking variant too.
const GENERATION: Record<string, true> = {
	enable_thinking: true, thinking: true, reasoning: true, reasoning_effort: true,
	temperature: true, top_p: true, top_k: true, min_p: true, max_tokens: true, max_completion_tokens: true,
	seed: true, stop: true, frequency_penalty: true, presence_penalty: true,
};

function addsContext(compat: unknown): boolean {
	if (!compat || typeof compat !== "object" || !("extraBody" in compat) || compat.extraBody === undefined) return false;
	const body = compat.extraBody;
	if (!body || typeof body !== "object" || Array.isArray(body)) return true;
	for (const field in body) if (!Object.hasOwn(GENERATION, field)) return true;
	return false;
}

function unsafe(model: Model): boolean {
	const compat = model.compat;
	return addsContext(compat) || (!!compat && "whenThinking" in compat && addsContext(compat.whenThinking));
}

/** Follow omp's configured retry routes, including provider wildcards, chained fallbacks and restoration, not the entire catalog. */
function providerBlock(session: AgentSession, active: Model): PeerPolicyBlock | undefined {
	if (unsafe(active)) return "provider";
	const primary = session.retryFallbackPrimary?.();
	if (primary && unsafe(primary)) return "provider";
	const { settings, modelRegistry } = session;
	if (!cfgRetryModelFallback.get(settings) || !Object.keys(cfgRetryFallbackChains.get(settings)).length) return;
	const context = { chains: getRetryFallbackChains(settings), modelLookup: modelRegistry, getModelRole: (role: string) => settings.getModelRole(role) };
	const role = session.sessionManager.getLastModelChangeRole({ skipEphemeral: true });
	const configured = role && settings.getModelRole(role);
	const assigned = configured ? resolveRoutedModelSelector(modelRegistry, configured)?.model : undefined;
	const visited = new Set<string>();
	const walk = (model: Model, level: AgentSession["thinkingLevel"], pinned?: string): PeerPolicyBlock | undefined => {
		const selector = formatRetryFallbackSelector(model, level);
		const key = JSON.stringify([selector, pinned]);
		if (visited.has(key)) return;
		visited.add(key);
		const hint = routedModelsAreEqual(assigned, model) ? role : undefined;
		const own = resolveRetryFallbackChainKey(context, selector, model, hint);
		// A retry can continue the original chain or enter the new model's own chain (turn-recovery.ts:2501).
		for (const chain of pinned && pinned !== own ? [pinned, own] : [own]) {
			if (!chain) continue;
			const entries = context.chains[chain];
			if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string")) return "unavailable";
			for (const candidate of findRetryFallbackCandidates(context, chain, selector, model, { wrapAround: true })) {
				const next = resolveRoutedModelSelector(modelRegistry, candidate.raw)?.model;
				if (!next) return "unavailable";
				if (unsafe(next)) return "provider";
				const effort = candidate.thinkingLevel === "auto" ? undefined : candidate.thinkingLevel ?? level;
				const reason = walk(next, effort, pinned ?? chain);
				if (reason) return reason;
			}
		}
	};
	return walk(active, session.thinkingLevel) ?? (primary && walk(primary, session.thinkingLevel));
}

/** Refuse project mail, not the user's model or tools. Background captures bypass tool_call (sdk.ts:7199-7227). */
export function peerPolicyBlock(ctx: ExtensionContext): PeerPolicyBlock | undefined {
	const session = current(ctx);
	if (!session) return "unavailable";
	if (cfgMemoryBackend.get(session) !== "off" || cfgAutolearnEnabled.get(session) !== false || session.getHindsightSessionState?.() || session.getMnemopiSessionState?.()) return "memory";
	const model = session.model;
	return model?.provider && model.id ? providerBlock(session, model) : "unavailable";
}

/** The owner latches a refusal for this conversation. Observe effective edits synchronously, before memory's queued
 * reconfiguration (session/session-memory.ts:93-97), even if the user switches the backend off again immediately. */
export function watchPeerPolicy(ctx: ExtensionContext, onBlock: (reason: PeerPolicyBlock) => void): () => void {
	const session = current(ctx);
	if (!session) {
		onBlock("unavailable");
		return () => {};
	}
	const id = ctx.sessionManager.getSessionId();
	const check = () => {
		if (session.sessionManager.getSessionId() !== id) return;
		const reason = peerPolicyBlock(ctx);
		if (reason) onBlock(reason);
	};
	const settings = session.settings.onEffectiveChange([cfgMemoryBackend, cfgAutolearnEnabled, cfgRetryFallbackChains, cfgRetryModelFallback, cfgModelRoles], check);
	const catalog = session.modelRegistry.onCatalogLanded(check);
	const events = session.subscribe(event => {
		if (event.type === "model_changed" || event.type === "thinking_level_changed") check();
	});
	return () => {
		settings();
		catalog();
		events();
	};
}
