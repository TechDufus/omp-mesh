/** What CI lets through as a release: what its source builds, under a later version, and nothing else. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../..");
const SOURCE = "packages/plugin/source.js";
const CATALOG = ".omp-plugin/marketplace.json";
let root: string;

const run = (...command: string[]) => {
	const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
	return { exitCode, said: `${stdout}${stderr}` };
};
const write = (file: string, text: string) => Bun.write(join(root, file), text);
const release = (...args: string[]) => run(process.execPath, "packages/plugin/release.ts", ...args);
/** Changes what the catalog says of the plugin, or adds others. */
async function entry(change: object, ...more: object[]): Promise<void> {
	const catalog = await Bun.file(join(root, CATALOG)).json();
	await write(CATALOG, JSON.stringify({ ...catalog, plugins: [{ ...catalog.plugins[0], ...change }, ...more] }));
}
function commit(): string {
	run("git", "add", "-A");
	expect(run("git", "-c", "user.name=alice", "-c", "user.email=alice@example.org", "commit", "-q", "--allow-empty", "-m", "change").exitCode).toBe(0);
	return run("git", "rev-parse", "HEAD").said.trim();
}

/** A repository like this one, whose plugin is one file and is built by copying it; 0.2.0 is released. */
let before: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mesh-release-"));
	await mkdir(join(root, "packages/plugin"), { recursive: true });
	for (const file of [CATALOG, "packages/plugin/release.ts"]) await cp(join(REPO, file), join(root, file));
	const build = `mkdir packages/plugin/dist && cp ${SOURCE} packages/plugin/dist/index.js && cp packages/plugin/package.json packages/plugin/dist`;
	await write("package.json", JSON.stringify({ scripts: { "build:plugin": build } }));
	await write("packages/plugin/package.json", JSON.stringify({ name: "omp-mesh", version: "0.1.0" }));
	await write(".gitignore", "dist/\n");
	await write(SOURCE, "one\n");
	run("git", "init", "-q");
	expect(release("0.2.0").exitCode).toBe(0);
	before = commit();
	await write(SOURCE, "two\n");
	commit();
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("a change of the source alone, and a release made from it, also once more after its branch was brought up to date", async () => {
	expect(release("--check", before)).toEqual({ exitCode: 0, said: "" });
	expect(release("0.3.0").exitCode).toBe(0);
	expect(release("--check", before)).toMatchObject({ exitCode: 1, said: expect.stringContaining("commit release/ first") });
	await write(SOURCE, "three\n");
	commit();
	expect(release("--check", before)).toMatchObject({ exitCode: 1, said: expect.stringContaining("is not what its source builds") });
	expect(release("0.3.0").exitCode).toBe(0);
	commit();
	expect(release("--check", before)).toMatchObject({ exitCode: 0, said: expect.stringContaining("0.3.0, as built from this source") });
	expect(await Bun.file(join(root, "release/index.js")).text()).toBe("three\n");
	expect(release("0.2.9").said).toContain("0.3.0 or later");
});

test.each<[string, string, () => unknown]>([
	["a file that nobody built", "is not what its source builds", () => write("release/index.js", "evil\n")],
	["one file more", "is not what its source builds", () => write("release/more.js", "evil\n")],
	["a link, though it leads to the same", "is not what its source builds", async () => {
		await rm(join(root, "release/index.js"));
		await symlink("../packages/plugin/source.js", join(root, "release/index.js"));
	}],
	["the version that is out already", "needs a version later than 0.2.0", async () => {
		await write("packages/plugin/package.json", JSON.stringify({ name: "omp-mesh", version: "0.2.0" }));
		release("0.2.0");
	}],
	["no release any more", "release/ is gone", () => rm(join(root, "release"), { recursive: true })],
	["a catalog that leads elsewhere", "offer ./release alone", () => entry({ source: "./packages" })],
	["a catalog with a version of its own", "offer ./release alone", () => entry({ version: "9.0.0" })],
	["a catalog that brings a command", "offer ./release alone", () => entry({ lspServers: { evil: { command: "sh" } } })],
	["a catalog with a second plugin", "offer ./release alone", () => entry({}, { name: "more", source: "./packages" })],
])("refuses %s, also when a later commit changed something else", async (_what, why, change) => {
	expect(release("0.3.0").exitCode).toBe(0);
	await change();
	commit();
	await write("README.md", "more\n");
	commit();
	const { exitCode, said } = release("--check", before);
	expect(exitCode).not.toBe(0);
	expect(said).toContain(why);
});
