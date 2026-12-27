/** The plugin as people get it: from this repository's own catalog, with omp's own commands. */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { version } from "../../packages/plugin/package.json";
import { HEARTBEAT_MS } from "../../packages/protocol/src";
import { isolatedEnv, until } from "../harness/omp";
import { command, connected, OMP, PATH, PLUGIN, pair, World } from "./world";

let world: World;
beforeAll(async () => {
	world = await World.create({ here: true });
});
afterEach(() => world.tell());
afterAll(() => world?.close());

test("the plugin bundle includes both complete HPKE license notices", async () => {
	const bundle = await readFile(PLUGIN, "utf8");
	const core = await realpath(createRequire(PLUGIN).resolve("@hpke/core/package.json"));
	const common = createRequire(core).resolve("@hpke/common/package.json");
	for (const manifest of [core, common]) {
		const notice = await readFile(join(dirname(manifest), "LICENSE"), "utf8");
		expect(bundle.includes(notice.trim()), `missing license from ${manifest}`).toBe(true);
	}
});

test("installs from the catalog; a version installed under a running omp is announced there, and the next start loads it", async () => {
	const root = join(world.root, "laptop");
	const env = isolatedEnv(root, PATH);
	for (const dir of [env.HOME, env.XDG_RUNTIME_DIR, env.TMPDIR, env.PI_CODING_AGENT_DIR]) await mkdir(dir, { recursive: true, mode: 0o700 });
	const plugin = async (...args: string[]) => {
		const proc = Bun.spawn([OMP, "plugin", ...args], { env, cwd: root, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`omp plugin ${args.join(" ")}: ${out}${err}`);
	};
	// The repository as a clone has it, with the plugin that was just built as its release.
	const clone = join(world.root, "clone");
	await cp(join(import.meta.dir, "../../.omp-plugin"), join(clone, ".omp-plugin"), { recursive: true });
	await cp(dirname(PLUGIN), join(clone, "release"), { recursive: true });
	await plugin("marketplace", "add", clone);
	await plugin("install", "omp-mesh@omp-mesh");
	const { laptop } = await pair(world, "install", { installed: true });
	expect(await command(laptop, "/mesh")).toContain(`\nomp-mesh ${version}.`);

	for (const file of ["index.js", "package.json"]) {
		const path = join(clone, "release", file);
		await Bun.write(path, (await readFile(path, "utf8")).replaceAll(`"${version}"`, '"9.9.9"'));
	}
	await plugin("marketplace", "update", "omp-mesh");
	await plugin("upgrade", "omp-mesh@omp-mesh");
	const said = (text: string) => laptop.frames.filter(frame => JSON.stringify(frame).includes(text)).length;
	const notice = `omp-mesh 9.9.9 is installed, and this omp still runs ${version}. /restart loads it`;
	await until("the notice", () => said(notice) || undefined, 30_000);
	expect(said("/restart for 9.9.9")).toBeGreaterThan(0);
	expect(await command(laptop, "/mesh")).toContain(`\nomp-mesh ${version} runs here, and 9.9.9 is installed: /restart loads it.`);
	// It looks again every fifteen seconds.
	await Bun.sleep(HEARTBEAT_MS + 1000);
	expect(said(notice)).toBe(1);

	await laptop.close();
	const again = await world.omp("laptop", join(root, "code/install"), { installed: true });
	await connected(again);
	expect(await command(again, "/mesh")).toContain("\nomp-mesh 9.9.9.");
});
