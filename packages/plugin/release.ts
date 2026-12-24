/**
 * Makes a release: `bun run release 0.3.0` sets the version, builds the plugin and puts it into `release/`, from where omp
 * installs it. Machines get it once that is merged to `main`, and CI refuses a release that is not what its source builds.
 */
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import manifest from "./package.json";

const version = process.argv[2] ?? "";
if (!/^\d+\.\d+\.\d+$/.test(version) || Bun.semver.order(version, manifest.version) !== 1) {
	console.error(`usage: bun run release <version>, one later than ${manifest.version}`);
	process.exit(2);
}
await Bun.write(join(import.meta.dir, "package.json"), `${JSON.stringify({ ...manifest, version }, null, "\t")}\n`);
// A process of its own, from where CI builds too: the bundle names its files from there.
const root = join(import.meta.dir, "../..");
if ((await Bun.spawn([process.execPath, "run", "build:plugin"], { cwd: root, stdout: "ignore", stderr: "inherit" }).exited) !== 0) process.exit(1);
await rm(join(root, "release"), { recursive: true, force: true });
await cp(join(import.meta.dir, "dist"), join(root, "release"), { recursive: true });
console.log(`release/ holds omp-mesh ${version}. Commit it with packages/plugin/package.json in a pull request of its own.`);
