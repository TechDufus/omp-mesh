/**
 * Bundles the plugin into one file: an installed plugin meets a compiled omp that has no `node_modules` beside it. The
 * `dist` folder is complete in itself, to copy to a machine and install there with `omp plugin install <folder>`.
 */
import { join } from "node:path";
import { version } from "./package.json";

const result = await Bun.build({
	entrypoints: [join(import.meta.dir, "src/index.ts")],
	outdir: join(import.meta.dir, "dist"),
	target: "bun",
	// Served by omp itself; a second copy would have a registry of its own.
	external: ["@oh-my-pi/pi-catalog", "@oh-my-pi/pi-catalog/*", "@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-coding-agent/*", "@oh-my-pi/pi-utils", "@oh-my-pi/pi-utils/*"],
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
await Bun.write(
	join(import.meta.dir, "dist/package.json"),
	`${JSON.stringify({ name: "omp-mesh", version, private: true, type: "module", omp: { extensions: ["./index.js"] } }, null, "\t")}\n`,
);
