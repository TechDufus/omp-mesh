/**
 * omp as a person sees it in Tern, with a teammate there: the other tests drive omp over RPC, where none of its screens
 * read the registry. Needs Tern; TERN_BIN names one that is not on PATH.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { isolatedEnv, until } from "../harness/omp";
import { findTern, type NativeOmp, startNativeOmp } from "../harness/tern";
import { command, connected, heard, OMP, PATH, PLUGIN, WEB_APP, World } from "./world";

const TERN = findTern(PATH);
if (!TERN) console.warn("Skipping test/e2e/native.test.ts: Tern is not installed (no `tern` on PATH, and TERN_BIN is not set).");

test.skipIf(!TERN)("omp stays up in Tern with a teammate there, draws no card for them and writes to them", async () => {
	const world = await World.create();
	let native: NativeOmp | undefined;
	try {
		const relay = await world.relay();
		await relay.admin("project", "add", "web-app", WEB_APP);
		await relay.admin("member", "add", "alice", "--project", "web-app");
		const desktop = await world.omp("desktop", await world.checkout("desktop", "web-app", WEB_APP));
		await command(desktop, `/mesh connect ${await relay.invite("alice")}`);
		const desk = await connected(desktop);
		// The machine joins over RPC; what it then knows is there for the omp that has a screen.
		const code = /ompm1:\S+/.exec(await command(desktop, "/mesh connect"))?.[0];
		const project = await world.checkout("screen", "web-app", WEB_APP);
		const joining = await world.omp("screen", project);
		await command(joining, `/mesh connect ${code}`);
		await connected(joining);
		await joining.close();

		const machine = join(world.root, "screen");
		native = await startNativeOmp({ tern: TERN!, omp: OMP, machine, project, extension: PLUGIN, env: isolatedEnv(machine, PATH) });
		// The count in the status line is drawn after the teammates are in the registry.
		await native.shows(/mesh web-app · 1 /);
		// omp redraws its tray a moment after the registry changes, and that is where it died. Nothing says when it has:
		// this is another process, and the fix is that no card appears.
		await Bun.sleep(2000);
		await native.alive();
		expect((await native.texts()).filter(text => text.includes("@web-app") || text.includes(desk))).toEqual([]);

		await native.submit(`SCRIPT:${JSON.stringify([["write", { path: `agent://${desk}`, content: "SIDEQ from the screen" }]])}`);
		await until("the teammate to read it", async () => {
			await native?.alive();
			return heard(desktop).includes("from the screen") ? true : undefined;
		});

		// What waits for the person is drawn above the composer: the status line is gone on a narrow window.
		const screen = await until("the screen's address", async () => new RegExp(`^\\s+(?!${desk}\\b)(alice@\\S+\\.\\d+)\\s+idle\\b`, "m").exec(await command(desktop, "/mesh"))?.[1]);
		await desktop.tool("write", { path: `agent://${screen}?progress`, content: "JUST-NEWS for the screen" });
		await native.shows("wait for your next prompt");
		await native.alive();
	} finally {
		await native?.quit();
		await world.close();
	}
}, 90_000);
