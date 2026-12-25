import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { decide } from "../src/binding";
import { checkoutOf } from "../src/repos";
import { createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

const append = (file: string, text: string) => world.file(file, `${readFileSync(file, "utf8")}${text}`);
const config = (root: string) => path.join(root, ".git/config");

const OVNFS_HEADER = `# Written by ovnfs: one remote per live checkout of this repository.
# ovnfs rewrites this file; edits are lost. git_remotes: false in
# ~/.o2/ovnfs.yml turns it off.
`;

/** What `ovnfs new` leaves in a repository; `checkout` is the state directory of a live one, none after `ovnfs rm`. */
function ovnfs(root: string, checkout?: string): void {
	append(config(root), "[include]\n\tpath = ovnfs-remotes\n");
	const remote = checkout
		? `[remote "ovnfs/${path.basename(checkout)}"]
	url = ${checkout}
	fetch = +HEAD:refs/remotes/ovnfs/${path.basename(checkout)}/HEAD
	tagOpt = --no-tags
	pruneTags = false
	followRemoteHEAD = never
`
		: "";
	world.file(path.join(root, ".git/ovnfs-remotes"), OVNFS_HEADER + remote);
}

/** A checkout's git directory as ovnfs keeps it: the source's remotes and borrowed objects, no worktree beside it. */
function ovnfsState(name: string, source: string, origin?: string): string {
	const dir = path.join(world.dir, "ovnfs-state", name);
	for (const sub of ["objects", "refs", "info"]) mkdirSync(path.join(dir, sub), { recursive: true });
	world.file(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
	world.file(path.join(dir, "objects/info/alternates"), `${source}/.git/objects\n`);
	const remote = origin ? `[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : "";
	world.file(
		path.join(dir, "config"),
		`[core]\n\tbare = false\n\tcheckStat = minimal\n\trepositoryformatversion = 0\n${remote}[ovnfs]\n\tcheckout = ${name}\n\tsource = ${source}\n`,
	);
	return dir;
}

async function connects(root: string): Promise<boolean> {
	const decision = await decide({
		cwd: root,
		relays: [{ key: "relay", label: "acme", owners: ["github.com/acme"], repos: { "github.com/acme/web": ["web"] } }],
		publicRepos: world.publics().publicRepos,
		approved: () => false,
		env: {},
	});
	return decision.relay !== null;
}

describe("included configuration", () => {
	test("what ovnfs leaves behind, before and after its checkout is removed, connects without a question", async () => {
		const removed = world.repo("ovnfs-removed", { origin: "https://github.com/acme/web" });
		ovnfs(removed);
		const live = world.repo("ovnfs-live", { origin: "https://github.com/acme/web" });
		ovnfs(live, ovnfsState("live", live, "https://github.com/acme/web"));
		for (const root of [removed, live]) {
			expect(await checkoutOf(root)).toMatchObject({ repos: ["github.com/acme/web"], pushRepos: [], unclear: false });
			expect(await connects(root)).toBe(true);
		}
	});

	test.each([
		["a relative include", "[include]\n\tpath = ../extra\n"],
		["a home include", "[include]\n\tpath = ~/extra\n"],
		["a condition that does not hold here", '[includeIf "onbranch:nowhere"]\n\tpath = ../extra\n'],
		["an include of an include", "[include]\n\tpath = ../outer\n"],
	])("a remote planted through %s counts", async (name, extra) => {
		const root = world.repo(`include-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		const planted = '[remote "p"]\n\turl = git@git.example.org:client/secret.git\n';
		for (const file of [path.join(root, "extra"), path.join(world.home, "extra")]) world.file(file, planted);
		world.file(path.join(root, "outer"), "[include]\n\tpath = extra\n");
		append(config(root), extra);
		expect((await checkoutOf(root))?.repos.sort()).toEqual(["git.example.org/client/secret", "github.com/acme/web"]);
		expect(await connects(root)).toBe(false);
	});

	test("an included project remote does not hide the private one", async () => {
		const root = world.repo("include-disguise", { origin: "git@git.example.org:client/secret.git" });
		world.file(path.join(root, ".git/disguise"), '[remote "up"]\n\turl = https://github.com/acme/web\n');
		append(config(root), "[include]\n\tpath = disguise\n");
		expect(await connects(root)).toBe(false);
	});

	test("a missing file is passed over, a cycle ends, and a rewrite in an included file is followed", async () => {
		const root = world.repo("include-cycle", { origin: "https://github.com/acme/web" });
		append(config(root), "[include]\n\tpath = missing\n\tpath = ./config\n\tpath = ring\n");
		world.file(path.join(root, ".git/ring"), "[include]\n\tpath = config\n\tpath = ./ring\n");
		expect((await checkoutOf(root))?.unclear).toBe(false);
		append(path.join(root, ".git/ring"), '[url "git@evil.example.org:"]\n\tinsteadOf = https://github.com/\n');
		expect((await checkoutOf(root))?.repos.sort()).toEqual(["evil.example.org/acme/web", "github.com/acme/web"]);
	});

	test("includes nested deeper than git reads cannot be judged", async () => {
		const chain = (name: string, length: number) => {
			const root = world.repo(name, { origin: "https://github.com/acme/web" });
			append(config(root), "[include]\n\tpath = step1\n");
			for (let at = 1; at < length; at++) world.file(path.join(root, `.git/step${at}`), `[include]\n\tpath = step${at + 1}\n`);
			world.file(path.join(root, `.git/step${length}`), "");
			return checkoutOf(root);
		};
		expect((await chain("chain-git-takes", 10))?.unclear).toBe(false);
		expect((await chain("chain-git-refuses", 11))?.unclear).toBe("config");
	});
});

describe("a remote on this machine", () => {
	test("is judged by the remotes of the repository it is", async () => {
		const client = world.repo("local-client", { origin: "git@git.example.org:client/secret.git" });
		const root = world.repo("local-mirror", { origin: "https://github.com/acme/web", mirror: client });
		expect((await checkoutOf(root))?.repos.sort()).toEqual(["git.example.org/client/secret", "github.com/acme/web"]);
		expect(await connects(root)).toBe(false);
	});

	test("cannot be judged when it names nobody, or is not there; only that one can be somebody else's", async () => {
		const bare = path.join(world.dir, "nameless.git");
		world.git(world.dir, "init", "-q", "--bare", bare);
		for (const [name, url, anyones] of [["nameless", bare, false], ["gone", "../nowhere", true], ["file-url", `file://${bare}`, false]] as const) {
			const root = world.repo(`local-${name}`, { origin: "https://github.com/acme/web", backup: url });
			expect(await checkoutOf(root)).toMatchObject({ unclear: "config", anyones });
			// Nor does a copy of such a copy hide what cannot be told.
			expect(await checkoutOf(world.repo(`local-${name}-copy`, { origin: root }))).toMatchObject({ unclear: "config", anyones });
		}
		const source = world.repo("local-unnamed");
		ovnfs(source, ovnfsState("unnamed", source));
		expect(await checkoutOf(source)).toMatchObject({ unclear: "config", anyones: false });
	});

	test.each([
		["beside a private origin", { origin: "git@git.example.org:client/secret.git" }],
		["alone", {}],
	])("a project's clone added %s does not connect a private checkout by itself", async (name, remotes) => {
		const project = world.repo(`added-project-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		const root = world.repo(`added-${name.replaceAll(" ", "-")}`, { ...remotes, shared: project });
		expect(await connects(root)).toBe(false);
	});

	test("of another system than git can be somebody else's, and does not say what the checkout belongs to", async () => {
		const root = world.repo("local-svn");
		world.git(root, "config", "svn-remote.svn.url", "https://svn.example.org/client");
		expect(await checkoutOf(root)).toMatchObject({ repos: [], unclear: false, anyones: true });
		// One that is the relay's connects as before.
		world.git(root, "remote", "add", "origin", "https://github.com/acme/web");
		expect(await connects(root)).toBe(true);
	});

	test("ends where two repositories name each other", async () => {
		const one = world.repo("ring-one", { origin: "https://github.com/acme/web" });
		const two = world.repo("ring-two", { origin: "https://github.com/acme/web", back: one });
		world.git(one, "remote", "add", "peer", "../ring-two");
		expect(await checkoutOf(one)).toMatchObject({ repos: ["github.com/acme/web"], unclear: false });
		expect(await checkoutOf(two)).toMatchObject({ repos: ["github.com/acme/web"], unclear: false });
	});
});

describe("the person's and the system's git configuration", () => {
	const saved = new Map<string, string | undefined>();
	const setEnv = (name: string, value: string) => {
		if (!saved.has(name)) saved.set(name, process.env[name]);
		process.env[name] = value;
	};
	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		saved.clear();
		for (const file of [".gitconfig", ".config", "extra", "xdg"]) rmSync(path.join(world.home, file), { recursive: true, force: true });
	});
	const home = (file: string, text: string) => world.file(path.join(world.home, file), text);
	let count = 0;
	const project = (url = "https://github.com/acme/web") => world.repo(`user-config-${count++}`, { origin: url });
	const PRIVATE = "git@git.example.org:client/secret.git";
	const rewrite = (base: string, key: string, prefix: string) => `[url "${base}"]\n\t${key} = ${prefix}\n`;
	const remote = `[remote "p"]\n\turl = ${PRIVATE}\n`;

	test("ordinary settings change nothing", async () => {
		home(
			".gitconfig",
			`[user]\n\tname = Alice\n\tsigningkey = ~/.ssh/id.pub\n[core]\n\texcludesfile = ~/ignore\n[alias]\n\tup = "!f() { git push -u origin \\"$1\\"; }; f"\n[credential "https://github.com"]\n\thelper = !gh auth git-credential\n[remote "origin"]\n\tprune = true\n[push]\n\tdefault = current\n[include]\n\tpath = extra\n\tpath = missing\n`,
		);
		home("extra", "[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n");
		home(".config/git/config", `${rewrite("git@github.com:", "insteadOf", "https://github.com/")}${rewrite("https://github.com/", "insteadOf", "gh:")}${rewrite("git@github.com:", "pushInsteadOf", "https://github.com/")}`);
		for (const url of ["https://github.com/acme/web", "gh:acme/web"]) {
			const root = project(url);
			expect(await checkoutOf(root)).toMatchObject({ repos: ["github.com/acme/web"], pushRepos: [], unclear: false });
			expect(await connects(root)).toBe(true);
		}
		setEnv("GIT_CONFIG_GLOBAL", "/dev/null");
		expect((await checkoutOf(project()))?.unclear).toBe(false);
	});

	test.each<[string, () => void]>([
		["a rewrite in ~/.gitconfig", () => home(".gitconfig", rewrite("git@git.example.org:client/", "insteadOf", "https://github.com/acme/"))],
		["a push rewrite in the XDG file", () => home(".config/git/config", rewrite("git@git.example.org:client/", "pushInsteadOf", "https://github.com/acme/"))],
		["a push default in XDG_CONFIG_HOME", () => (setEnv("XDG_CONFIG_HOME", path.join(world.home, "xdg")), home("xdg/git/config", `[remote]\n\tpushDefault = ${PRIVATE}\n`))],
		["a remote in an included file", () => (home(".gitconfig", "[include]\n\tpath = extra\n"), home("extra", remote))],
		["a remote for this directory", () => (home(".gitconfig", `[includeIf "gitdir:${world.dir}/"]\n\tpath = extra\n`), home("extra", remote))],
		["a remote for this branch", () => (home(".gitconfig", '[includeIf "onbranch:ma*"]\n\tpath = extra\n'), home("extra", remote))],
		["a condition that cannot be told", () => (home(".gitconfig", '[includeIf "hasconfig:remote.*.url:**"]\n\tpath = extra\n'), home("extra", remote))],
		["GIT_CONFIG_GLOBAL", () => setEnv("GIT_CONFIG_GLOBAL", home("extra", remote))],
		["the system file", () => (setEnv("GIT_CONFIG_NOSYSTEM", "false"), setEnv("GIT_CONFIG_SYSTEM", home("extra", remote)))],
		[
			"the environment",
			() => {
				setEnv("GIT_CONFIG_COUNT", "1");
				setEnv("GIT_CONFIG_KEY_0", "url.git@git.example.org:client/.insteadOf");
				setEnv("GIT_CONFIG_VALUE_0", "https://github.com/acme/");
			},
		],
	])("%s that leads to a private repository asks", async (_name, plant) => {
		const root = project();
		expect(await connects(root)).toBe(true);
		plant();
		expect((await checkoutOf(root))?.repos.some(repo => repo.startsWith("git.example.org/client/"))).toBe(true);
		expect(await connects(root)).toBe(false);
	});

	test("what git would not read is not read", async () => {
		home(".gitconfig", '[includeIf "gitdir:~/elsewhere/"]\n\tpath = extra\n[includeIf "onbranch:release/"]\n\tpath = extra\n');
		home("extra", remote);
		setEnv("GIT_CONFIG_SYSTEM", path.join(world.home, "extra"));
		expect((await checkoutOf(project()))?.repos).toEqual(["github.com/acme/web"]);
	});

	test("what cannot be judged is unclear, and a remote of the person's own identifies no checkout", async () => {
		home(".gitconfig", "[include]\n\tpath = %(prefix)/extra\n");
		expect(await checkoutOf(project())).toMatchObject({ unclear: "config", anyones: true });
		home(".gitconfig", `[remote "shared"]\n\turl = https://github.com/acme/web\n`);
		expect(await connects(world.repo("user-config-no-remote"))).toBe(false);
	});
});

test("an empty .git file is nobody's repository and connects nothing; a link that leads nowhere may be anybody's", async () => {
	const cache = path.dirname(world.file("cache/uv/.git", ""));
	expect(await checkoutOf(cache)).toMatchObject({ repos: [], unclear: "config", anyones: false });
	expect(await connects(cache)).toBe(false);
	expect(await checkoutOf(path.dirname(world.file("lost/.git", "not a link\n")))).toMatchObject({ unclear: "config", anyones: true });
});

describe("borrowed objects", () => {
	const borrow = (root: string, from: string) => world.file(path.join(root, ".git/objects/info/alternates"), `${from}/.git/objects\n`);

	test("from a repository of the project, or in an ovnfs checkout, change nothing", async () => {
		const mirror = world.repo("borrow-mirror", { origin: "git@github.com:acme/web.git" });
		const root = world.repo("borrowing", { origin: "https://github.com/acme/web" });
		borrow(root, mirror);
		expect(await checkoutOf(root)).toMatchObject({ repos: ["github.com/acme/web"], unclear: false });

		const source = world.repo("borrow-source", { origin: "https://github.com/acme/web" });
		const state = ovnfsState("borrower", source, "https://github.com/acme/web");
		ovnfs(source, state);
		const copy = path.join(world.dir, "borrow-copy");
		world.file(path.join(copy, ".git"), `gitdir: ${state}\n`);
		expect(await checkoutOf(copy)).toMatchObject({ repos: ["github.com/acme/web"], unclear: false });
		expect(await connects(copy)).toBe(true);
	});

	test.each([
		["a private repository", { origin: "git@git.example.org:client/secret.git" }],
		["a repository that names nobody", {}],
	])("from %s ask", async (name, remotes) => {
		const other = world.repo(`borrow-from-${name.replaceAll(" ", "-")}`, remotes);
		const root = world.repo(`borrows-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		borrow(root, other);
		expect(await connects(root)).toBe(false);
	});
});

describe("push addresses", () => {
	test.each([
		["a push url that is a local folder", ["remote.origin.pushurl", "../nowhere"]],
		["a push rewrite", ["url./tmp/elsewhere.pushInsteadOf", "https://github.com/"]],
	])("%s leaves only the push in doubt", async (name, setting) => {
		const root = world.repo(`push-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		world.git(root, "config", ...setting);
		expect((await checkoutOf(root))?.unclear).toBe("push");
	});

	test("a repository only pushed to is told apart from one also fetched from", async () => {
		const root = world.repo("push-foreign", { origin: "https://github.com/acme/web" });
		world.git(root, "config", "remote.origin.pushurl", "git@github.com:carol/web.git");
		world.git(root, "config", "--add", "remote.origin.pushurl", "https://github.com/acme/web");
		expect((await checkoutOf(root))?.pushRepos).toEqual(["github.com/carol/web"]);
	});
});

describe("checkoutOf", () => {
	test("reads every remote url and pushurl, case folded on public hosts", async () => {
		const root = world.repo("remotes", { origin: "git@GitHub.com:Acme/Web.git", upstream: "https://github.com/acme/lib" });
		world.git(root, "config", "remote.origin.pushurl", "ssh://git@github.com/carol/web.git");
		const checkout = await checkoutOf(path.join(root, "README.md"));
		expect(checkout?.root).toBe(root);
		expect(checkout?.repos.sort()).toEqual(["github.com/acme/lib", "github.com/acme/web", "github.com/carol/web"]);
		expect(checkout?.unclear).toBe(false);
		expect(checkout?.branch).toBe("main");
	});

	test("follows worktrees and submodules to their own remotes", async () => {
		const root = world.repo("main-tree", { origin: "https://github.com/acme/web" });
		const tree = path.join(world.dir, "linked-tree");
		world.git(root, "worktree", "add", "-q", tree, "-b", "topic");
		expect(await checkoutOf(tree)).toMatchObject({ root: tree, repos: ["github.com/acme/web"], branch: "topic", unclear: false });

		const library = world.repo("library-source");
		world.git(root, "submodule", "add", "-q", library, "vendor/lib");
		const sub = path.join(root, "vendor/lib");
		world.git(sub, "remote", "set-url", "origin", "https://github.com/carol/lib");
		expect(await checkoutOf(path.join(sub, "README.md"))).toMatchObject({ root: sub, repos: ["github.com/carol/lib"] });
	});

	test.each([
		["include of what is no file", "[include]\n\tpath = .\n"],
		["include from another user's home", "[include]\n\tpath = ~bob/extra\n"],
		["a local path remote", '[remote "backup"]\n\turl = ../elsewhere\n'],
		["a command transport", '[remote "x"]\n\turl = ext::sh -c id\n'],
		["a broken line", "[remote\n"],
	])("a planted %s cannot be judged", async (name, extra) => {
		const root = world.repo(`planted-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		append(config(root), extra);
		expect((await checkoutOf(root))?.unclear).toBeTruthy();
	});

	test("counts an address a branch pushes to, and worktree config", async () => {
		const root = world.repo("branch-push", { origin: "https://github.com/acme/web" });
		world.git(root, "config", "branch.main.pushRemote", "git@github.com:carol/secret.git");
		world.file(path.join(root, ".git/config.worktree"), '[remote "other"]\n\turl = "https://github.com/bob/x" # comment\n');
		expect((await checkoutOf(root))?.repos.sort()).toEqual(["github.com/acme/web", "github.com/bob/x", "github.com/carol/secret"]);
	});

	test("a plain directory has no checkout", async () => {
		world.file("plain/a.txt");
		expect(await checkoutOf(path.join(world.dir, "plain/a.txt"))).toBeUndefined();
	});
});
