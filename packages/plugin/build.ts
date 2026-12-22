/** Bundles the plugin into one file: an installed plugin meets a compiled omp that has no `node_modules` beside it. */
import { join } from "node:path";

const result = await Bun.build({
	entrypoints: [join(import.meta.dir, "src/index.ts")],
	outdir: join(import.meta.dir, "dist"),
	target: "bun",
	// Served by omp itself; a second copy would have a registry of its own.
	external: ["@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-coding-agent/*", "@oh-my-pi/pi-utils", "@oh-my-pi/pi-utils/*"],
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
