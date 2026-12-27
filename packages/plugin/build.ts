/**
 * Bundles the plugin into one file: an installed plugin meets a compiled omp that has no `node_modules` beside it. The
 * `dist` folder is complete in itself: `release.ts` publishes it, and `omp plugin install <folder>` tries it out.
 */
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { version } from "./package.json";

// In an isolated install, common is visible from core's real directory, not from the plugin.
const core = dirname(await realpath(Bun.resolveSync("@hpke/core/package.json", import.meta.dir)));
const common = dirname(Bun.resolveSync("@hpke/common/package.json", core));
const [coreLicense, commonLicense] = await Promise.all([core, common].map(dir => Bun.file(join(dir, "LICENSE")).text()));

const result = await Bun.build({
	entrypoints: [join(import.meta.dir, "src/index.ts")],
	outdir: join(import.meta.dir, "dist"),
	target: "bun",
	banner: `/*! @hpke/core\n${coreLicense}\n*/\n/*! @hpke/common\n${commonLicense}\n*/`,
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
