import { afterEach, expect, test } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isAgentViewSession, isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { StandIns } from "../src/peers";

const peers = new StandIns(async () => {});
afterEach(() => peers.clear());

const session = (address: string) => {
	const found = AgentRegistry.global().get(address)?.session;
	if (!found) throw new Error("not registered");
	return found;
};

test("omp takes a teammate neither for a session of its own nor for one it can show", () => {
	peers.add("bob@laptop.1");
	expect(isLocalAgentSession(session("bob@laptop.1"))).toBe(false);
	expect(isAgentViewSession(session("bob@laptop.1"))).toBe(false);
});

test("omp's screens can follow a teammate and stop doing so, as Tern's tray does with every agent", () => {
	peers.add("bob@laptop.1");
	const stop = session("bob@laptop.1").subscribe(() => {});
	stop();
	expect(session("bob@laptop.1").getSessionStats().cost).toBe(0);
});

test("a person cannot run a teammate's conversation from here", async () => {
	peers.add("bob@laptop.1");
	await expect(session("bob@laptop.1").prompt("do it")).rejects.toThrow("on another machine");
	await expect(session("bob@laptop.1").applyAgentModelChange({ kind: "task", patterns: [] })).rejects.toThrow("on another machine");
});
