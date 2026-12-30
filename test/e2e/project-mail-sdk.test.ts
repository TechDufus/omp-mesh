/** SDK input bypasses the RPC and interactive input hooks, even in an omp driven over RPC. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "../harness/omp";
import { command, connected, inbox, lists, peerMessages, WEB_APP, World, write } from "./world";

let world: World;
beforeAll(async () => { world = await World.create({ here: true }); });
afterAll(() => world?.close());

// omp 19.8.9 agent-session.ts:2282–2292 notifies listeners after queuing the idle wake. Let delivery
// return, then submit on the same session before the window's timer can fire (11137–11140, 12271).
const sdkInput = (sender: string) => `
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
export default pi => pi.on("session_start", (_, ctx) => {
	if (ctx.agent.kind !== "main") return;
	const session = AgentRegistry.global().get(MAIN_AGENT_ID).session;
	const stop = session.subscribeWakeState(() => {
		if (!session.hasQueuedIrcFrom(${JSON.stringify(sender)})) return;
		stop();
		queueMicrotask(() => session.prompt("SDK-INPUT").then(
			() => ctx.ui.notify("SDK: done"),
			error => ctx.ui.notify("SDK: " + error),
		));
	});
});
`;

test("an SDK prompt during a project wake keeps the input and leaves the disputed mail unconfirmed and out of model history", async () => {
	const relay = await world.relay();
	await relay.admin("project", "add", "web-app", WEB_APP);
	await relay.admin("member", "add", "alice", "--project", "web-app");
	await relay.admin("member", "add", "bob", "--project", "web-app");
	const alice = await world.omp("desk", await world.checkout("desk", "web-app", WEB_APP));
	await command(alice, `/mesh connect ${await relay.invite("alice")} as desk`);
	const desk = await connected(alice);
	const bob = await world.omp("home", await world.checkout("home", "web-app", WEB_APP), { ahead: sdkInput(desk) });
	await command(bob, `/mesh connect ${await relay.invite("bob")} as home`);
	const home = await connected(bob);
	await lists(alice, home);
	await inbox(bob, "Settings", "Other people's agents: Ask once", "Automatic");

	const mark = bob.frames.length;
	expect((await write(alice, home, "DISPUTED-MAIL")).isError).toBe(false);
	await bob.frame("the disputed IRC card", mark, f => f.type === "irc_message" && JSON.stringify(f.message).includes("DISPUTED-MAIL"));
	const result = await bob.frame("the SDK prompt to finish", mark, f => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).startsWith("SDK: "));
	expect(result.message).toBe("SDK: done");
	expect(bob.findMessage("SDK-INPUT")?.message.role).toBe("user");
	expect(bob.findMessage("DISPUTED-MAIL")).toBeUndefined();
	await until("the disputed wake to end unconfirmed", () => relay.mail().at(-1)?.includes(`${home}  message  unconfirmed`) || undefined);

	await bob.turn([], "NEXT-INPUT\n").done();
	expect(bob.findMessage("NEXT-INPUT")?.message.role).toBe("user");
	expect((await write(alice, home, "FRESH-MAIL")).isError).toBe(false);
	await until("a new standalone project wake", () => peerMessages(bob, "FRESH-MAIL") === 1 || undefined);
	await until("the fresh wake to be recorded", () => relay.mail().at(-1)?.includes(`${home}  message  recorded`) || undefined);
	expect(relay.mail()[0]).toContain(`${home}  message  unconfirmed`);
	expect(bob.findMessage("DISPUTED-MAIL")).toBeUndefined();
}, 120_000);
