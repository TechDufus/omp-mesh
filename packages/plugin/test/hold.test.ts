import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { decide } from "../src/binding";
import { type HoldScope, mentionReason, readReason } from "../src/hold";
import { createWorld, type World } from "./git-fixture";

let world: World;
let own: string;
let secret: string;
let lib: string;
let above: string;

beforeAll(() => {
	world = createWorld();
	own = world.repo("code/web", { origin: "https://github.com/acme/web" }, { "src/a.ts": "a\n", ".gitignore": "ignored\n" });
	secret = world.repo("code/secret", { origin: "https://github.com/carol/secret" }, { "src/key.ts": "k\n" });
	lib = world.repo("open/lib", { origin: "https://github.com/bob/lib" }, { "src/pub.ts": "p\n", ".gitignore": ".env\n" });
	above = path.join(world.dir, "code");
	symlinkSync(path.join(secret, "src/key.ts"), path.join(own, "shortcut.ts"));
});
afterAll(() => world.dispose());

const scope = (change: Partial<HoldScope> = {}) => world.scope(own, { public: ["github.com/bob/lib"], ...change });
const read = (target: string, change?: Partial<HoldScope>) => readReason("read", { path: target }, scope(change));

describe("file paths", () => {
	test("the relay's repository and files outside any checkout do not hold", async () => {
		world.file("plain/notes.txt");
		for (const target of ["src/a.ts", "src/a.ts:1-20", "src/missing.ts", ".", path.join(world.dir, "plain/notes.txt")]) expect(await read(target)).toBeUndefined();
	});

	test.each([
		["absolute", () => path.join(secret, "src/key.ts")],
		["relative with selectors", () => "../secret/src/key.ts:5-9,20:raw"],
		["a symlink out of the repository", () => "shortcut.ts"],
		["a list", () => "src/a.ts;../secret/src/key.ts"],
		["a comma list", () => "src/a.ts:1-2,8,../secret/src/key.ts"],
		["a glob", () => "../secret/**/*.ts"],
		["braces", () => "{src,../secret/src}/*.ts"],
		["an archive member", () => "../secret/src/key.ts:inner/file"],
	])("a foreign file named as %s holds", async (_name, target) => {
		expect(await read(target())).toEqual({ kind: "repository", what: "github.com/carol/secret" });
	});

	test("a search above a foreign repository holds, one inside the relay's does not", async () => {
		expect(await readReason("grep", { pattern: "x", path: above }, scope())).toEqual({ kind: "repository", what: "github.com/carol/secret" });
		expect(await readReason("grep", { pattern: "x" }, scope())).toBeUndefined();
		expect(await readReason("glob", { path: `${above}/**/*.ts` }, scope())).toBeDefined();
	});

	test("another repository of the same owner holds: accepting an owner is not accepting everything it has", async () => {
		const legal = world.repo("code/legal", { origin: "git@github.com:Acme/Legal.git" }, { "a.md": "a\n" });
		expect(await read(path.join(legal, "a.md"))).toEqual({ kind: "repository", what: "github.com/acme/legal" });
	});

	test("an approved repository does not hold", async () => {
		expect(await read(path.join(secret, "src/key.ts"), { allowed: ["github.com/carol/secret"] })).toBeUndefined();
	});

	test("a repository without a remote holds", async () => {
		const scratch = world.repo("scratch");
		expect(await read(path.join(scratch, "README.md"))).toEqual({ kind: "repository", what: scratch });
	});

	test("a public clone holds only for what is not published", async () => {
		expect(await read(path.join(lib, "src/pub.ts"))).toBeUndefined();
		expect(await readReason("grep", { path: lib }, scope())).toBeUndefined();
		const env = world.file(path.join(lib, ".env"), "TOKEN=1\n");
		expect(await read(env)).toEqual({ kind: "file", what: env });
		// A search skips ignored files unless told otherwise.
		expect(await readReason("grep", { path: lib }, scope())).toBeUndefined();
		expect(await readReason("grep", { path: lib, gitignore: false }, scope())).toEqual({ kind: "file", what: env });
		const draft = world.file(path.join(lib, "src/draft.ts"), "d\n");
		expect(await readReason("grep", { path: path.join(lib, "src") }, scope())).toEqual({ kind: "file", what: draft });
		world.file(path.join(lib, "src/pub.ts"), "changed\n");
		expect(await read(path.join(lib, "src/pub.ts"))).toMatchObject({ kind: "file" });
	});

	test("edit, ast and lsp tools carry their paths too", async () => {
		const key = path.join(secret, "src/key.ts");
		const inputs: [string, Record<string, unknown>][] = [
			["edit", { input: `@@:open ${key}\n@@:find\nk\n@@:rep\nz\n` }],
			["edit", { input: `*** Begin Patch\n*** Update File: ${key}\n*** End Patch\n` }],
			["edit", { input: `[${key}#0A1F]\nSWAP 1:\n` }],
			["edit", { path: key, edits: [] }],
			["ast_grep", { pat: "k", path: key }],
			["ast_edit", { paths: [key], ops: [] }],
			["lsp", { action: "hover", file: key }],
			["mcp__files__open", { file_path: key }],
		];
		for (const [tool, input] of inputs) expect(await readReason(tool, input, scope())).toBeDefined();
		expect(await readReason("write", { path: "src/new.ts", content: `see ${key}` }, scope())).toBeUndefined();
	});
});

describe("a public clone's own files", () => {
	let clone: string;
	let env: string;
	beforeAll(() => {
		clone = world.repo("open/kit", { origin: "https://github.com/bob/lib" }, { "src/a.txt": "a\n", ".gitignore": ".env\n" });
		env = world.file(path.join(clone, ".env"), "TOKEN=1\n");
	});
	const inside = () => world.scope(clone, { public: ["github.com/bob/lib"] });
	const bash = (command: string) => readReason("bash", { command }, inside());

	test("an ignored file holds however a command comes to read it", async () => {
		for (const command of ["cat .env", "grep -r TOKEN .", "grep -rn TOKEN", "rg -uu TOKEN", "rg --no-ignore TOKEN .", "fd -I env -x cat", "find . -name '*env' -exec cat {} +", "find . -type f | xargs cat"])
			expect([command, await bash(command)]).toEqual([command, { kind: "file", what: env }]);
		expect(await readReason("eval", { code: 'Bun.$`cat .env`' }, inside())).toEqual({ kind: "file", what: env });
	});

	test("a search that keeps to the ignore files, or to published files, does not hold", async () => {
		for (const command of ["rg TOKEN", "rg -trust TOKEN", "grep -r TOKEN src", "cat src/a.txt"]) expect([command, await bash(command)]).toEqual([command, undefined]);
	});

	test("an untracked file holds what searches it", async () => {
		const draft = world.file(path.join(clone, "src/draft.txt"), "d\n");
		for (const command of ["rg d src", "grep -r d src", "cat src/draft.txt"]) expect([command, await bash(command)]).toEqual([command, { kind: "file", what: draft }]);
	});
});

describe("git in a public clone", () => {
	const PRINTS = [
		"git diff",
		"git -C . show HEAD",
		"git log --oneline",
		"git --no-pager log -p",
		"git stash show -p",
		"git stash list",
		"git grep p",
		"git blame a.txt",
		"git cat-file -p HEAD",
		"git reflog",
		"git branch -vv",
		"git status -v",
	];
	let origin: string;
	beforeAll(() => {
		origin = world.repo("history/source", {}, { "a.txt": "p\n", ".gitignore": ".env\n" });
		// Another file, so that the one the commands name reads the same in a clone that is behind.
		world.file(path.join(origin, "b.txt"), "q\n");
		world.git(origin, "add", "-A");
		world.git(origin, "commit", "-q", "-m", "second");
	});
	const clone = (name: string) => {
		const root = path.join(world.dir, "history", name);
		world.git(world.dir, "clone", "-q", origin, root);
		world.git(root, "remote", "set-url", "origin", "https://github.com/bob/lib");
		return root;
	};
	const run = (root: string, command: string) => readReason("bash", { command }, world.scope(root, { public: ["github.com/bob/lib"] }));

	test("nothing of its own, also behind its remote, does not hold", async () => {
		const clean = clone("clean");
		const behind = clone("behind");
		world.git(behind, "reset", "-q", "--hard", "HEAD~1");
		// The reflog of that reset only has published commits.
		for (const root of [clean, behind]) for (const command of PRINTS) expect([command, await run(root, command)]).toEqual([command, undefined]);
	});

	const commit = (root: string) => {
		world.file(path.join(root, "a.txt"), "private\n");
		world.git(root, "commit", "-q", "-am", "fix the hole nobody knows of");
	};

	test.each<[string, (root: string) => void]>([
		["an unpushed commit", commit],
		["a commit only the reflog has", root => (commit(root), world.git(root, "reset", "-q", "--hard", "origin/main"))],
		["a stash", root => (world.file(path.join(root, "a.txt"), "private\n"), world.git(root, "stash", "-q"))],
		["a staged change", root => (world.file(path.join(root, "a.txt"), "private\n"), world.git(root, "add", "-A"), world.file(path.join(root, "a.txt"), "p\n"))],
		["an unstaged change", root => world.file(path.join(root, "a.txt"), "private\n")],
		["an untracked file", root => world.file(path.join(root, "new.txt"), "private\n")],
	])("%s holds what prints contents or messages", async (name, change) => {
		const root = clone(name.replaceAll(" ", "-"));
		change(root);
		for (const command of PRINTS) expect([command, await run(root, command)]).toMatchObject([command, { kind: "file" }]);
		for (const command of ["git status", "git branch -a", "git fetch"]) expect([command, await run(root, command)]).toEqual([command, undefined]);
	});

	test("argument lists, omp's git URLs and the person's approval are judged alike", async () => {
		const root = clone("other-ways");
		commit(root);
		const scope = world.scope(root, { public: ["github.com/bob/lib"] });
		expect(await readReason("eval", { code: 'subprocess.run(["git", "log"])' }, scope)).toEqual({ kind: "file", what: root });
		expect(await readReason("read", { path: "git://log" }, scope)).toEqual({ kind: "file", what: root });
		expect(await readReason("bash", { command: "git log" }, { ...scope, allowed: [root] })).toBeUndefined();
	});

	test("a grep told to read ignored files holds for them", async () => {
		const root = clone("ignored");
		const env = world.file(path.join(root, ".env"), "TOKEN=1\n");
		expect(await run(root, "git grep TOKEN")).toBeUndefined();
		for (const command of ["git grep --no-index TOKEN", "git grep --untracked --no-exclude-standard TOKEN"]) expect(await run(root, command)).toEqual({ kind: "file", what: env });
	});
});

describe("a checkout that pushes elsewhere", () => {
	test("says that the push address is what holds", async () => {
		const local = world.repo("push/local", { origin: "https://github.com/acme/web" });
		world.git(local, "config", "remote.origin.pushurl", path.join(world.dir, "nowhere.git"));
		expect(await read(path.join(local, "README.md"))).toEqual({ kind: "push", what: local });
		expect(await read(path.join(local, "README.md"), { allowed: [local] })).toBeUndefined();

		const foreign = world.repo("push/foreign", { origin: "https://github.com/acme/web" });
		world.git(foreign, "config", "remote.origin.pushurl", "git@github.com:carol/web.git");
		expect(await read(path.join(foreign, "README.md"))).toEqual({ kind: "push", what: "github.com/carol/web" });

		// A foreign repository that is fetched from is the bigger reason.
		world.git(foreign, "remote", "add", "upstream", "https://github.com/carol/secret");
		expect(await read(path.join(foreign, "README.md"))).toEqual({ kind: "repository", what: "github.com/carol/secret" });
	});
});

describe("a submodule of another repository", () => {
	test("holds what reads inside it, and nothing beside it", async () => {
		const root = world.repo("sub/app", { origin: "https://github.com/acme/web" }, { "a.txt": "a\n" });
		world.git(root, "submodule", "add", "-q", world.repo("sub/source", {}, { "key.ts": "k\n" }), "vendor/client");
		world.git(path.join(root, "vendor/client"), "remote", "set-url", "origin", "git@git.example.org:client/secret.git");
		const within = () => world.scope(root);
		const held = { kind: "repository" as const, what: "git.example.org/client/secret" };
		expect(await readReason("read", { path: "vendor/client/key.ts" }, within())).toEqual(held);
		expect(await readReason("grep", { pattern: "k" }, within())).toEqual(held);
		expect(await readReason("bash", { command: "cat vendor/client/key.ts" }, within())).toEqual(held);
		expect(await readReason("bash", { command: "rg k" }, within())).toEqual(held);
		expect(await readReason("read", { path: "a.txt" }, within())).toBeUndefined();
		// The submodule is no remote of the checkout: it connects, and only reading there holds.
		const decision = await decide({ cwd: root, relays: [{ key: "r", label: "acme", owners: ["github.com/acme"], repos: within().repos }], publicRepos: within().publicRepos, approved: () => false, env: {} });
		expect(decision.relay).toBe("r");
	});
});

describe("omp data", () => {
	test("another conversation's session file and artifacts follow transcriptAllowed", async () => {
		const sessions = path.join(world.home, ".omp/agent/sessions/x");
		const file = world.file(path.join(sessions, "t_other.jsonl"), `${JSON.stringify({ type: "session", id: "other" })}\n`);
		const artifact = world.file(path.join(sessions, "t_other/0.log"));
		for (const target of [file, artifact]) {
			expect(await read(target)).toEqual({ kind: "transcript", what: "other" });
			expect(await read(target, { transcriptAllowed: id => id === "other" })).toBeUndefined();
			expect(await read(target, { ownRoots: [file, path.join(sessions, "t_other")] })).toBeUndefined();
		}
	});

	test("memory and databases in the agent directory hold, skills do not", async () => {
		const memory = world.file(path.join(world.home, ".omp/agent/memories/p/MEMORY.md"));
		const database = world.file(path.join(world.home, ".omp/agent/history.db"));
		const skill = world.file(path.join(world.home, ".omp/agent/skills/s/SKILL.md"));
		expect(await read(memory)).toEqual({ kind: "memory", what: memory });
		expect(await read(database)).toEqual({ kind: "file", what: database });
		expect(await read(skill)).toBeUndefined();
		expect(await readReason("grep", { path: "~" }, scope())).toBeDefined();
	});

	test("recall holds unless memory is kept per project", async () => {
		expect(await readReason("recall", { query: "x" }, scope())).toMatchObject({ kind: "memory" });
		expect(await readReason("reflect", { query: "x" }, scope({ memoryIsLocal: true }))).toBeUndefined();
	});
});

describe("URLs", () => {
	test.each([
		["pr://carol/secret/3", "url"],
		["pr://github.com/carol/secret/3/diff/all", "url"],
		["issue://carol/secret?state=all", "url"],
		["mr://carol/group/secret/4", "url"],
		["https://github.com/carol/secret/blob/main/a.ts", "url"],
		["https://raw.githubusercontent.com/carol/secret/main/a.ts", "url"],
		["https://api.github.com/repos/carol/secret/contents", "url"],
		["www.github.com/carol/secret", "url"],
		["ssh://host/etc/passwd", "url"],
		["vault://notes/a.md", "url"],
		["mcp://server/thing", "url"],
		["security://scans", "url"],
		["gopher://example.org", "url"],
		["urn:example:document", "url"],
		["memory://root", "memory"],
		["session://0198-abc", "transcript"],
		["history://4242", "transcript"],
		["agent://4242/Main", "transcript"],
	])("%s holds", async (url, kind) => {
		expect(await read(url)).toMatchObject({ kind });
	});

	test.each([
		"pr://acme/web/3",
		"pr://12",
		"issue://bob/lib/1",
		"https://github.com/acme/web/pull/3",
		"https://example.org/page",
		"help://read",
		"omp://docs",
		"skill://commit",
		"rule://x",
		"local://plan.md",
		"artifact://3",
		"proc://job",
		"cfg://model",
		"git://status",
		"conflict://1",
		"agent://Helper",
		"agent://Main.Child/report",
		"agent://bob@web",
		"agent://peers?all",
		"history://Helper",
		"session://",
	])("%s does not hold", async url => {
		expect(await read(url)).toBeUndefined();
	});

	test("a host the person stopped being asked about does not hold, and no other host with it", async () => {
		const allowed = { allowed: ["ssh://build-box"] };
		expect(await read("ssh://build-box/var/log/app.log:1-20", allowed)).toBeUndefined();
		expect(await readReason("bash", { command: "cat ssh://build-box/etc/hosts" }, scope(allowed))).toBeUndefined();
		expect(await read("ssh://other-box/etc/hosts", allowed)).toMatchObject({ kind: "url" });
		expect(await readReason("bash", { command: "cat ssh://build-box/a ssh://other-box/b" }, scope(allowed))).toMatchObject({ kind: "url" });
		// No host is named, so there is nothing that could have been allowed.
		expect(await read("ssh://", allowed)).toMatchObject({ kind: "url" });
	});

	test("an allowed transcript does not hold", async () => {
		expect(await read("session://s1", { transcriptAllowed: id => id === "s1" })).toBeUndefined();
	});

	test("a numbered request is judged by the working directory's repository", async () => {
		expect(await readReason("read", { path: "pr://7" }, world.scope(secret))).toMatchObject({ kind: "url" });
		expect(await readReason("read", { path: "git://diff" }, world.scope(secret))).toMatchObject({ kind: "repository" });
	});

	test("forge tools are judged by the repository they name", async () => {
		expect(await readReason("github", { op: "file_read", repo: "carol/secret", path: "a" }, scope())).toMatchObject({ kind: "url" });
		expect(await readReason("github", { op: "file_read", repo: "acme/web", path: "a" }, scope())).toBeUndefined();
		expect(await readReason("github", { op: "search_repos", query: "x" }, scope())).toBeDefined();
	});
});

describe("commands and code", () => {
	test.each([
		() => `cat ${secret}/src/key.ts`,
		() => "head -n 3 ../secret/src/key.ts",
		() => "cd .. && cd secret && ls",
		() => "git -C ../secret log -p",
		() => `cat ${secret.replace(world.dir, "$HOME/..")}/src/key.ts`,
		() => "rg TOKEN ..",
		() => "sh -c 'cat ../secret/src/key.ts'",
		() => "cat shortcut.ts",
		() => "gh pr view 3 -R carol/secret",
		() => "gh repo clone carol/secret",
		() => "gh api repos/carol/secret/contents",
		() => "git clone git@github.com:carol/secret.git",
		() => "git fetch https://github.com/carol/secret",
		() => "cat pr://carol/secret/1",
		() => "curl -s https://github.com/carol/secret/raw/main/a",
		() => "cat session://abc",
		() => "cat memory://root",
		() => "ssh://host/file",
	])("bash %# holds", async command => {
		expect(await readReason("bash", { command: command() }, scope())).toBeDefined();
	});

	test.each([
		"bun test src/a.ts",
		"cd src && ls && cat a.ts",
		"git log --oneline",
		"rg TODO",
		"echo hi > agent://bob@web",
		"echo hi > agent://4242",
		"curl https://example.org/api 2>/dev/null",
		"psql postgres://localhost/db",
		"gh pr list",
		"gh pr view 3 -R acme/web",
		"cat /etc/hostname",
	])("bash %p does not hold", async command => {
		expect(await readReason("bash", { command }, scope())).toBeUndefined();
	});

	test("eval source is scanned the same way", async () => {
		for (const code of [`open("${secret}/src/key.ts").read()`, 'await read("../secret/src/key.ts")', 'read("issue://carol/secret/2")', 'subprocess.run(["gh", "pr", "diff", "-R", "carol/secret"])'])
			expect(await readReason("eval", { language: "py", code }, scope())).toBeDefined();
		expect(await readReason("eval", { language: "js", code: 'const ratio = a / b // half\nawait read("src/a.ts")' }, scope())).toBeUndefined();
	});

	test("what the person types: mentions, ! and $", async () => {
		for (const text of ["look at @../secret/src/key.ts please", `@"${secret}/src/key.ts"`, "@pr://carol/secret/1", "!cat ../secret/src/key.ts", "!! cat ../secret/src/key.ts", "$ open('../secret/src/key.ts')"])
			expect(await mentionReason(text, scope())).toBeDefined();
		for (const text of ["ask @bob about ../secret/src/key.ts", "mail alice@example.org", "see @src/a.ts", "$HOME is set", "!ls"]) expect(await mentionReason(text, scope())).toBeUndefined();
	});

	test("a command run inside a public clone holds only when it reads unpublished content", async () => {
		const clone = world.repo("open/tool", { origin: "https://github.com/bob/lib" }, { "a.txt": "a\n" });
		mkdirSync(path.join(clone, "out"));
		const inside = () => world.scope(clone, { public: ["github.com/bob/lib"] });
		expect(await readReason("bash", { command: "cat a.txt" }, inside())).toBeUndefined();
		world.file(path.join(clone, "local.env"), "K=1\n");
		expect(await readReason("bash", { command: "cat local.env" }, inside())).toMatchObject({ kind: "file" });
	});
});
