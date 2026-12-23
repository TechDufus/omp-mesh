/**
 * Whether a compiled omp serves `@oh-my-pi/pi-catalog/models` to a bundle built as the plugin is. A static import that
 * omp does not serve stops the whole extension from loading. `bun catalog.ts <omp binary>...`
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { startOmp, until } from "../../test/harness/omp";

const path = process.env.PATH!.split(":").filter(dir => !dir.includes("node_modules")).join(":");
const root = await mkdtemp("/var/tmp/omp-mesh-catalog-");
const built = await Bun.build({
	entrypoints: [join(import.meta.dir, "usage-extension.ts")],
	outdir: join(root, "dist"),
	target: "bun",
	external: ["@oh-my-pi/*"],
});
if (!built.success) throw new AggregateError(built.logs);
let failed = false;
for (const binary of process.argv.slice(2)) {
	const name = Bun.spawnSync([binary, "--version"], { env: { HOME: root } }).stdout.toString().trim() || binary;
	const log = join(root, `${name.replace("/", "-")}.jsonl`);
	const project = join(root, `project-${name.replace("/", "-")}`);
	await mkdir(project, { recursive: true });
	const omp = await startOmp([binary], root, name.replace("/", "-"), path, built.outputs[0].path, "openai-completions", "supportsDeveloperRole: true", { project, control: false, env: { USAGE_LOG: log } });
	try {
		omp.send({ id: "catalog", type: "prompt", message: "/probe-catalog" });
		const line = await until("the catalog", async () => (await readFile(log, "utf8").catch(() => "")).split("\n").find(one => one.includes('"event":"catalog"')), 15_000);
		const { providers, anthropic } = JSON.parse(line) as { providers: number; anthropic: number };
		console.log(`PASS ${name}: ${providers} providers, ${anthropic} anthropic models`);
	} catch (error) {
		failed = true;
		console.log(`FAIL ${name}: ${error instanceof Error ? error.message : error}`);
	}
	const { stderr } = await omp.close();
	if (stderr.includes("pi-catalog")) console.log(`     stderr: ${stderr.split("\n").find(one => one.includes("pi-catalog"))}`);
}
await rm(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
