/**
 * What machines install. `bun run release 0.3.0` sets the version, builds the plugin and puts it into `release/`; machines
 * get it once that is merged to `main`. `bun run release --check <commit>` is for CI: it fails when `release/` changed
 * since that commit and is not what the source here builds, or has no later version, and when the catalog offers
 * anything else.
 */
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const MANIFEST = join(import.meta.dir, "package.json");
const RELAY_MANIFEST = join(ROOT, "packages/relay/package.json");
const DIST = join(import.meta.dir, "dist");
const RELEASE = join(ROOT, "release");

const run = (...command: string[]) => Bun.spawnSync(command, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

function fail(why: string): never {
	console.error(why);
	process.exit(1);
}

/** In a process of its own and always from the same place: the bundle names its files from there. */
async function build(): Promise<void> {
	await rm(DIST, { recursive: true, force: true });
	const { exitCode, stderr } = run(process.execPath, "run", "build:plugin");
	if (exitCode !== 0) fail(`the plugin does not build: ${stderr}`);
}

async function make(version: string): Promise<void> {
	const manifest = await Bun.file(MANIFEST).text();
	const last: string = JSON.parse(manifest).version;
	// The same one again is for a branch that was brought up to date.
	if (!/^\d+\.\d+\.\d+$/.test(version) || Bun.semver.order(version, last) < 0) fail(`usage: bun run release <version>, ${last} or later`);
	await Bun.write(MANIFEST, manifest.replace(/("version":\s*")[^"]*/, `$1${version}`));
	if (await Bun.file(RELAY_MANIFEST).exists()) {
		const relayManifest = await Bun.file(RELAY_MANIFEST).text();
		await Bun.write(RELAY_MANIFEST, relayManifest.replace(/("version":\s*")[^"]*/, `$1${version}`));
	}
	// It names the version too, and the next install of anybody would change it.
	const locked = run(process.execPath, "install", "--lockfile-only");
	if (locked.exitCode !== 0) fail(`bun.lock could not be brought up to date: ${locked.stderr}`);
	await build();
	await rm(RELEASE, { recursive: true, force: true });
	await cp(DIST, RELEASE, { recursive: true });
	console.log(`release/ holds omp-mesh ${version}. Commit it with packages/plugin/package.json, packages/relay/package.json and bun.lock in a pull request of its own.`);
}

async function check(before: string): Promise<void> {
	const { plugins } = await Bun.file(join(ROOT, ".omp-plugin/marketplace.json")).json();
	// omp takes more from an entry than that: a version before that of the release, and commands to run.
	if (plugins.length !== 1 || plugins[0].source !== "./release" || Object.keys(plugins[0]).some(key => !["name", "source", "description"].includes(key))) fail("the catalog has to offer ./release alone, with nothing but a name and a description");
	// git tells of no difference in a file it does not know.
	if (run("git", "status", "--porcelain", "--", "release").stdout.length > 0) fail("commit release/ first: only what is committed is checked");
	if (run("git", "diff", "--quiet", before, "--", "release").exitCode === 0) return;
	if (!(await Bun.file(join(RELEASE, "package.json")).exists())) fail("release/ is gone: machines install from it");
	const { version } = await Bun.file(join(RELEASE, "package.json")).json();
	const last = run("git", "show", `${before}:release/package.json`);
	// omp installs a version once: under the same number this would reach some machines and not others.
	if (last.exitCode === 0 && Bun.semver.order(version, JSON.parse(last.stdout.toString()).version) !== 1) fail(`release/ changed, so it needs a version later than ${JSON.parse(last.stdout.toString()).version}`);
	await build();
	// A link would lead out of what was compared.
	const { exitCode, stdout } = run("diff", "-r", "--no-dereference", "packages/plugin/dist", "release");
	if (exitCode !== 0) fail(`release/ is not what its source builds. Bring the branch up to date and run \`bun run release ${version}\` again.\n${stdout}`);
	console.log(`release/ holds omp-mesh ${version}, as built from this source`);
}

const [first = "", before] = process.argv.slice(2);
if (first === "--check" && before) await check(before);
else await make(first);
