import { afterEach, expect, test } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { buildTrayItems, collectTrayInput, TrayMemory } from "@oh-my-pi/pi-coding-agent/modes/tray";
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

test("Tern's tray shows nothing for a teammate: no finished card to open or kill", () => {
	peers.add("bob@laptop.1");
	peers.add("bob@web-app");
	const input = collectTrayInput({
		observers: { getSessions: () => [] },
		refs: AgentRegistry.global().list(),
		manager: undefined,
		snapshot: () => null,
		irc: undefined,
		showAgents: true,
		canFocus: true,
		canSwitchModel: () => false,
		reviving: new Set(),
	});
	expect(buildTrayItems(input, new TrayMemory()).items).toEqual([]);
});

test("a teammate that was killed from omp's hub can be written to again once the roster is read", async () => {
	const sent: string[] = [];
	const own = new StandIns(async address => void sent.push(address));
	own.add("carol@laptop.1");
	const registry = AgentRegistry.global();
	// What omp's kill leaves behind.
	registry.detachSession("carol@laptop.1");
	registry.setStatus("carol@laptop.1", "aborted");
	own.keep(new Set(["carol@laptop.1"]));
	const receipt = await IrcBus.global().send({ from: "Main", to: "carol@laptop.1", body: "back?" });
	expect(receipt.outcome).not.toBe("failed");
	expect(sent).toEqual(["carol@laptop.1"]);
	own.expect("carol@laptop.1", "none");
	own.clear();
});

test("a question omp's wait still counts as open is closed by a reply from another address, or by none coming", async () => {
	const bus = IrcBus.global();
	const open = () => bus.unansweredSends("Main", 0).map(one => one.to);
	peers.add("dave@web-app");
	peers.add("erin@web-app");
	await bus.send({ from: "Main", to: "dave@web-app", body: "port?" });
	await bus.send({ from: "Main", to: "erin@web-app", body: "port?" });
	expect(open()).toEqual(["dave@web-app", "erin@web-app"]);

	// An open `wait` looks again when it is told of a run state, which must not happen before the reply is there.
	const states: string[] = [];
	peers.expect("dave@web-app", "soon");
	session("dave@web-app").subscribeRunState(state => states.push(state));
	peers.answered("dave@web-app");
	expect(open()).toEqual(["erin@web-app"]);
	expect(states).toEqual([]);
	expect(session("dave@web-app").isStreaming).toBe(false);

	peers.expect("erin@web-app", "none");
	expect(open()).toEqual([]);
});

test("a person cannot run a teammate's conversation from here", async () => {
	peers.add("bob@laptop.1");
	await expect(session("bob@laptop.1").prompt("do it")).rejects.toThrow("on another machine");
	await expect(session("bob@laptop.1").applyAgentModelChange({ kind: "task", patterns: [] })).rejects.toThrow("on another machine");
});
