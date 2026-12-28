import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { symlinkSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { decide } from "../src/binding";
import { type HoldScope, mentionReason, readReason } from "../src/hold";
import ompMesh from "../src/index";
import { PublicRepos } from "../src/public";
import type { HoldReason } from "../src/sessions";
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

	test("any repository of an owner the person accepted is theirs, and one of nobody they accepted is not", async () => {
		const legal = world.repo("code/legal", { origin: "git@github.com:Acme/Legal.git" }, { "a.md": "a\n" });
		expect(await read(path.join(legal, "a.md"))).toBeUndefined();
		expect(await read(path.join(legal, "a.md"), { owners: ["github.com/alice"] })).toEqual({ kind: "repository", what: "github.com/acme/legal" });
	});

	test("on a server of its own only what the relay lists is the person's: what looks like an owner there can be everybody's", async () => {
		const hosted = { owners: ["git.example.org/scm"], repos: { "git.example.org/scm/acme/web": ["web"] } };
		const [web, client] = ["acme/web", "client/secret"].map(name => world.repo(`hosted/${name}`, { origin: `https://git.example.org/scm/${name}.git` }));
		expect(await read(path.join(web, "README.md"), hosted)).toBeUndefined();
		expect(await read(path.join(client, "README.md"), hosted)).toEqual({ kind: "repository", what: "git.example.org/scm/client/secret" });
	});

	test("what names nobody on this machine is the person's own", async () => {
		const scratch = world.repo("scratch");
		const hub = path.join(world.dir, "scratch.git");
		world.git(world.dir, "init", "-q", "--bare", hub);
		const copy = world.repo("scratch-copy", { origin: hub, other: scratch });
		for (const root of [scratch, copy]) expect(await read(path.join(root, "README.md"))).toBeUndefined();
	});

	test.each([
		["at an address that names no repository", "git@ssh.dev.azure.com:v3/client/app/app"],
		["in a folder that is not there", "../unplugged/client"],
		["behind a helper", "ext::ssh client %S /srv/app"],
	])("a repository whose only remote is %s can be anybody's", async (name, url) => {
		const root = world.repo(`untold/${name.replaceAll(" ", "-")}`, { origin: url });
		expect(await read(path.join(root, "README.md"))).toEqual({ kind: "unknown", what: root });
	});

	test("a public clone does not hold, nor does what the person has in it", async () => {
		world.file(path.join(lib, ".env"), "TOKEN=1\n");
		world.file(path.join(lib, "src/pub.ts"), "changed\n");
		for (const target of [".", ".env", "src/pub.ts"]) expect(await read(path.join(lib, target))).toBeUndefined();
		expect(await readReason("grep", { path: lib, gitignore: false }, scope())).toBeUndefined();
		expect(await readReason("bash", { command: `cat ${lib}/.env && git -C ${lib} diff` }, scope())).toBeUndefined();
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

describe("git push", () => {
	/** A mirror of somebody else's repository. */
	const bare = () => {
		const hub = path.join(world.dir, "hub.git");
		world.git(world.dir, "init", "-q", "--bare", hub);
		world.git(hub, "config", "remote.origin.url", "https://github.com/carol/secret");
		return hub;
	};
	const bash = (command: string) => readReason("bash", { command }, scope());

	test("reads nothing, from a bare repository on this disk or from a forge", async () => {
		const hub = bare();
		for (const command of [`git push ${hub} main`, `git push --repo=${hub} 2>&1 | tail -3`, `git -c core.x=1 push -u file://${hub} main > push.log`, "git push git@github.com:carol/secret.git main"])
			expect([command, await bash(command)]).toEqual([command, undefined]);
	});

	test("does not let through what else the command reads, or what cannot be judged", async () => {
		const hub = bare();
		const key = "../secret/src/key.ts";
		for (const command of [
			`git fetch ${hub}`,
			`git pull ${hub} main`,
			`git clone ${hub} copy`,
			`git push ${hub} && cat ${key}`,
			`git push ${hub} "$(cat ${key})"`,
			`git push --receive-pack="cat ${key}" ${hub}`,
			`git push ${hub} < ${hub}/HEAD`,
		])
			expect([command, await bash(command)]).toEqual([command, expect.anything()]);
	});
});

test("saying what is to be worked on reads nothing, whatever lies there", async () => {
	for (const paths of [["."], ["../elsewhere/secret"], ["/etc"]]) expect(await readReason("mesh", { op: "claim", paths }, scope())).toBeUndefined();
});

describe("the hooks around a tool call", () => {
	const LOADED = Symbol.for("omp-mesh.loaded");
	const shared = globalThis as { [LOADED]?: object };
	afterEach(() => {
		jest.useRealTimers();
		delete shared[LOADED];
	});

	/** The plugin's hooks on a mesh of which only `change` differs from one that answers at once. */
	function guarded(change: object) {
		const held: HoldReason[] = [];
		shared[LOADED] = {
			root: path.join(world.dir, "omp-mesh"),
			ready: Promise.resolve(),
			record: { relay: "r" },
			meter: { tool: () => {} },
			alias: () => {},
			worksOn: () => {},
			changedFiles: async () => undefined,
			toolStarted: () => {},
			holdScope: () => undefined,
			hold: (reason: HoldReason) => held.push(reason),
			writeRefusal: () => undefined,
			...change,
		};
		const hooks: Record<string, (event: object, ctx: object) => unknown> = {};
		ompMesh({
			// Those registered last are the guard's.
			on: (name: string, handler: (event: object, ctx: object) => unknown) => {
				if (name === "tool_call" || name === "tool_result") hooks[name] = handler;
			},
			registerCommand: () => {},
		} as unknown as ExtensionAPI);
		const ctx = { cwd: own, agent: { kind: "main" } };
		const call = async (toolName: string, input: Record<string, unknown>) => hooks.tool_call({ toolName, input, toolCallId: "1" }, ctx);
		/** While a call of a `reply` runs, omp lists it with the agent that made it. */
		const result = async (event: object, { reply = true, kind = "main" } = {}) => {
			const session = { agent: { state: { pendingToolCalls: new Set(reply ? ["1"] : []) } } } as unknown as AgentSessionHandle;
			AgentRegistry.global().register({ id: "Caller", displayName: "Caller", kind: "sub", session, sessionFile: null, status: "running" });
			const said = await hooks.tool_result({ toolCallId: "1", isError: false, input: {}, content: [], ...event }, { ...ctx, agent: { id: "Caller", kind } });
			AgentRegistry.global().unregister("Caller");
			return said;
		};
		return { call, result, held };
	}

	test("what waits for the agent goes with the result of a call in its reply, not with one made in a cell", async () => {
		const notes: [string, boolean][] = [];
		const { result } = guarded({
			toolEnded: () => {},
			takeFacts: () => "a fact",
			remoteRead: () => undefined,
			// To whom the note goes: the main agent hears it as a fact.
			changedFiles: async ([file]: string[], _cwd: string, toMain: boolean) => (notes.push([file, toMain]), toMain ? undefined : "a note"),
		});
		const write = (path: string) => ({ toolName: "write", input: { path } });
		expect(await result(write("a.md"))).toEqual({ additionalContext: "a fact" });
		expect(await result(write("b.md"), { reply: false })).toBeUndefined();
		expect(await result(write("c.md"), { kind: "sub" })).toEqual({ additionalContext: "a note" });
		expect(await result(write("d.md"), { kind: "sub", reply: false })).toBeUndefined();
		expect(notes).toEqual([["a.md", true], ["b.md", true], ["c.md", false], ["d.md", true]]);
	});

	test("only files that a call really changed count as changed", async () => {
		const seen: string[][] = [];
		const { result } = guarded({ toolEnded: () => {}, takeFacts: () => undefined, remoteRead: () => undefined, changedFiles: async (files: string[]) => void seen.push(files) });
		const input = { input: "@@:open a.md\n@@:find\nx\n@@:rep\ny\n@@:open b.md\n@@:find\nx\n@@:rep\ny\n" };
		const files = (...perFileResults: object[]) => ({ diff: "+y", perFileResults });
		await result({ toolName: "edit", input, details: { diff: "+y" } });
		await result({ toolName: "edit", input, isError: true, details: files({ path: "a.md", diff: "+y" }, { path: "b.md", diff: "" }) });
		// One of omp's modes does not call the whole failed.
		await result({ toolName: "edit", input, details: files({ path: "a.md", diff: "", isError: true }, { path: "b.md", diff: "+y" }) });
		await result({ toolName: "edit", input, details: files({ path: "new.md", sourcePath: "old.md", diff: "" }) });
		for (const details of [undefined, "failed", { diff: "" }]) await result({ toolName: "edit", input, isError: true, details });
		await result({ toolName: "write", input: { path: "c.md" }, isError: true, details: { diff: "+y" } });
		await result({ toolName: "write", input: { path: "c.md" } });
		expect(seen).toEqual([["a.md", "b.md"], ["a.md"], ["b.md"], ["old.md", "new.md"], ["c.md"]]);
	});

	test("a write to a teammate is told and drawn in the plugin's words, not omp's", async () => {
		const { result } = guarded({
			toolEnded: () => {},
			takeFacts: () => undefined,
			remoteRead: () => undefined,
			takeSent: (address: string) => ({ text: `Stored for ${address}.`, outcome: "stored" }),
		});
		const written = await result({
			toolName: "write",
			input: { path: "agent://bob@web" },
			content: [{ type: "text", text: "Delivered to bob@web." }],
			details: { op: "send", receipts: [{ to: "bob@web", outcome: "woken" }] },
		});
		expect(written).toEqual({ content: [{ type: "text", text: "Stored for bob@web." }], details: { op: "send", receipts: [{ to: "bob@web", outcome: "stored" }] } });
	});

	test("does not wait for a question nobody answered, unless it writes to another agent", async () => {
		jest.useFakeTimers();
		const { call, held } = guarded({ ready: new Promise<void>(() => {}) });
		expect(await call("todo", {})).toBeUndefined();
		const read = call("read", { path: "src/a.ts" });
		const write = call("write", { path: "agent://bob@web", content: "x" });
		jest.advanceTimersByTime(20_000);
		expect(await read).toBeUndefined();
		expect(await write).toEqual({ block: true, reason: expect.stringContaining("nothing is written to another agent") });
		expect(held).toEqual([]);
	});

	test("goes on when telling what it reads takes too long, and still counts what is found out later", async () => {
		jest.useFakeTimers();
		const answer = Promise.withResolvers<boolean>();
		const publicRepos = { verdict: () => answer.promise } as unknown as HoldScope["publicRepos"];
		const { call, held } = guarded({ holdScope: () => scope({ publicRepos }) });
		const read = call("read", { path: path.join(secret, "src/key.ts") });
		jest.advanceTimersByTime(20_000);
		expect(await read).toBeUndefined();
		expect(held).toEqual([]);
		jest.useRealTimers();
		answer.resolve(false);
		for (let turn = 0; held.length === 0 && turn < 400; turn++) await Bun.sleep(5);
		expect(held).toEqual([{ kind: "repository", what: "github.com/carol/secret" }]);
	});

	test("a write to another session on this machine is made only when the two are not kept apart", async () => {
		const { call } = guarded({ apart: async (pid: number) => (pid === 7 ? "kept apart" : undefined) });
		expect(await call("write", { path: "agent://8", content: "x" })).toBeUndefined();
		for (const [tool, input] of [["write", { path: "agent://7", content: "x" }], ["bash", { command: "echo x > agent://8; echo x > agent://7" }], ["eval", { code: 'await write("agent://7", "x")' }]] as const)
			expect(await call(tool, input)).toEqual({ block: true, reason: "kept apart" });
	});
});

describe("a checkout that pushes elsewhere", () => {
	test("holds when that is somebody else's, or cannot be told", async () => {
		const local = world.repo("push/local", { origin: "https://github.com/acme/web" });
		world.git(local, "config", "remote.origin.pushurl", path.join(world.dir, "nowhere.git"));
		expect(await read(path.join(local, "README.md"))).toEqual({ kind: "unknown", what: local });

		const foreign = world.repo("push/foreign", { origin: "https://github.com/acme/web" });
		world.git(foreign, "config", "remote.origin.pushurl", "git@github.com:carol/web.git");
		expect(await read(path.join(foreign, "README.md"))).toEqual({ kind: "repository", what: "github.com/carol/web" });

		// What is fetched from is named first.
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
		const decision = await decide({ cwd: root, relays: [{ key: "r", label: "acme", owners: ["github.com/acme"], repos: { "github.com/acme/web": ["web"] } }], publicRepos: within().publicRepos, approved: () => false, env: {} });
		expect(decision.relay).toBe("r");
	});
});

const THEIRS = { kind: "repository" as const, what: "github.com/carol/secret" };

describe("what omp keeps", () => {
	test("a transcript, and what lies beside it, holds for what its conversation has", async () => {
		const sessions = path.join(world.home, ".omp/agent/sessions/x");
		const transcript = (name: string, id: string) => world.file(path.join(sessions, name), `${JSON.stringify({ type: "session", id })}\n`);
		// A subagent has a transcript of its own there, under an id that nothing is known of.
		const files = [transcript("t_other.jsonl", "other"), world.file(path.join(sessions, "t_other/0.log")), transcript("t_other/Helper.jsonl", "helper")];
		for (const file of files) {
			expect(await read(file, { heldBy: async id => (id === "other" ? THEIRS : undefined) })).toEqual(THEIRS);
			expect(await read(file)).toBeUndefined();
		}
	});

	test("its other files and its memory do not hold", async () => {
		for (const file of ["memories/p/MEMORY.md", "history.db", "config.yml", "skills/s/SKILL.md"]) expect(await read(world.file(path.join(world.home, ".omp/agent", file)))).toBeUndefined();
		for (const tool of ["recall", "reflect"]) expect(await readReason(tool, { query: "https://github.com/carol/secret" }, scope())).toBeUndefined();
	});
});

describe("URLs", () => {
	test.each([
		"pr://carol/secret/3",
		"pr://github.com/carol/secret/3/diff/all",
		"issue://carol/secret?state=all",
		"https://github.com/carol/secret/blob/main/a.ts",
		"https://raw.githubusercontent.com/carol/secret/main/a.ts",
		"https://api.github.com/repos/carol/secret/contents",
		"www.github.com/carol/secret",
	])("%s holds", async url => {
		expect(await read(url)).toEqual(THEIRS);
	});

	test("a merge request holds for the whole path of its project", async () => {
		expect(await read("mr://carol/group/secret/4")).toEqual({ kind: "repository", what: "gitlab.com/carol/group/secret" });
	});

	test.each([
		["session://0198-abc", "0198-abc"],
		["history://4242", "4242"],
		["agent://4242/Main", "4242"],
	])("%s holds for what that conversation has", async (url, id) => {
		expect(await read(url, { heldBy: async asked => (asked === id ? THEIRS : undefined) })).toEqual(THEIRS);
		expect(await read(url)).toBeUndefined();
	});

	test.each([
		"pr://acme/web/3",
		"pr://12",
		"issue://bob/lib/1",
		"https://github.com/acme/web/pull/3",
		"https://github.com/advisories/GHSA-0000-0000-0000",
		"https://github.com/login/device",
		"https://gitlab.com/api/v4/projects",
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
		"ssh://host/etc/passwd",
		"vault://notes/a.md",
		"mcp://server/thing",
		"memory://root",
		"urn:example:document",
	])("%s does not hold", async url => {
		expect(await read(url)).toBeUndefined();
	});

	test("a numbered request is judged by the working directory's repository", async () => {
		for (const url of ["pr://7", "git://diff"]) expect(await readReason("read", { path: url }, world.scope(secret))).toEqual(THEIRS);
	});

	test("forge tools are judged by the repository they name, or by the working directory's", async () => {
		expect(await readReason("github", { op: "file_read", repo: "carol/secret", path: "a" }, scope())).toEqual(THEIRS);
		expect(await readReason("github", { op: "file_read", repo: "acme/web", path: "a" }, scope())).toBeUndefined();
		expect(await readReason("github", { op: "pr_view" }, world.scope(secret))).toEqual(THEIRS);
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
		() => 'sudo wget -q -O a "https://github.com/carol/secret/raw/main/a"',
		() => "tag=$(curl -s https://api.github.com/repos/carol/secret/tags | jq -r .[0].name)",
		() => 'gh api "repos/carol/secret/contents" --jq .name',
		() => "git -c protocol.version=2 ls-remote git@github.com:carol/secret.git",
		() => "git remote add -f up git@github.com:carol/secret.git",
		() => "git submodule add git@github.com:carol/secret.git lib",
		() => 'bash -c "cd /tmp && git clone git@github.com:carol/secret.git"',
		() => "bash <<'EOF'\ngit clone git@github.com:carol/secret.git\nEOF",
		() => "eval 'cd /tmp; gh api repos/carol/secret/contents'",
		// A quote that begins a command, however it is run.
		() => 'bash -c "git clone git@github.com:carol/secret.git"',
		() => "sh -c 'gh api repos/carol/secret/contents'",
		() => 'timeout 60 bash -euo pipefail -lc "gh pr view 3 -R carol/secret"',
		() => "bash -c $'git clone git@github.com:carol/secret.git'",
		() => 'bash <<< "git clone git@github.com:carol/secret.git"',
		() => 'sudo su - bob -c "git clone git@github.com:carol/secret.git"',
		() => "eval 'gh api repos/carol/secret/contents'",
		() => 'ssh box "git clone git@github.com:carol/secret.git"',
		() => "ssh \"$HOST\" 'gh api repos/carol/secret/contents'",
		() => "ssh -p 22 -i \"$KEY\" bob@box 'curl https://api.github.com/repos/carol/secret/contents'",
		() => "bash -c \"ssh box 'git clone git@github.com:carol/secret.git'\"",
		() => "bash -lc \"GIT_SSH_COMMAND='ssh -i k' git clone git@github.com:carol/secret.git\"",
		() => 'echo "$(gh api repos/carol/secret/contents)"',
		() => 'bash -c "rg TOKEN .."',
		() => "eval 'rg TOKEN ..'",
		() => "node -e \"require('child_process').execSync('gh api repos/carol/secret/contents')\"",
		() => "python3 -c \"os.system('git clone git@github.com:carol/secret.git')\"",
		() => "pwsh -Command 'gh api repos/carol/secret/contents'",
		() => 'watch "gh api repos/carol/secret/contents"',
		() => "tmux send-keys 'git clone git@github.com:carol/secret.git' Enter",
		() => 'parallel "gh api repos/carol/secret/contents" ::: a',
		() => 'flock /tmp/l -c "gh api repos/carol/secret/contents"',
		() => "x=`gh api repos/carol/secret/contents`",
		() => 'echo "at `gh api repos/carol/secret/contents`"',
		() => "bash -c \"cd x && sh -c 'gh api repos/carol/secret/contents'\"",
		() => "MSG='it'\"'\"'s' git clone git@github.com:carol/secret.git",
		// Non-allowlisted commands, substitutions, and smuggling attempts still hold (#104).
		() => 'echo "run gh api \\"repos/carol/secret/contents\\""',
		() => "bash -c \"echo 'run git clone git@github.com:carol/secret.git'\"",
		() => 'anything "gh api \\"repos/carol/secret/contents\\""',
		() => 'git commit -m "$(gh api repos/carol/secret/contents)"',
		() => 'git commit -m "fix `gh api repos/carol/secret/contents`"',
		() => 'git commit -m "it\'s ok" && gh api repos/carol/secret/contents',
		() => "git commit -m 'foo\\'; gh api repos/carol/secret/contents",
		() => 'git commit -m "foo\\\\" && gh api repos/carol/secret/contents',
		() => "git commit -m \"$(cat <<'EOF'; gh api repos/carol/secret/contents\nhi\nEOF\n)\"",
		() => "git commit -m \"$(cat <<EOF\n$(gh api repos/carol/secret/contents)\nEOF\n)\"",
		() => "git commit -m \"$(cat <<'EOF'\nhi\nEOF\ngh api repos/carol/secret/contents)\"",
		() => "git commit -F - <<EOF\n$(gh api repos/carol/secret/contents)\nEOF",
		() => 'git commit -m "$(case x in a) echo hi ;; esac)" && gh api repos/carol/secret/contents',
		() => 'echo "$(echo "git commit -m \'"; gh api repos/carol/secret/contents; echo "\'")"',
		() => 'git -c core.sshCommand="gh api repos/carol/secret/contents" commit -m "hi"',
		() => 'rg --pre="gh api repos/carol/secret/contents" foo src',
		() => "rg \"eval 'gh api repos/carol/secret'\" ../secret",
		() => 'rg "$(gh api repos/carol/secret/contents)" src',
		() => "rg <(gh api repos/carol/secret/contents) src",
		() => "grep -rn 'eval \"gh api repos/carol/secret\"' ../secret",
		() => 'gh pr create -R carol/secret --title "it\'s ok"',
		() => 'gh issue create --title "it\'s ok" -R carol/secret',
		() => 'gh api repos/carol/secret/contents -f body="it\'s ok"',
		() => "bash <<EOF\ngit commit -m \"hi\"\ngh api repos/carol/secret/contents\nEOF",
	])("bash %# holds", async command => {
		expect(await readReason("bash", { command: command() }, scope())).toEqual(THEIRS);
	});

	test("any command that runs in somebody else's repository holds", async () => {
		for (const command of ["git log", "make", "cd /tmp && ls"]) expect([command, await readReason("bash", { command }, world.scope(secret))]).toEqual([command, THEIRS]);
		expect(await readReason("eval", { code: 'subprocess.run(["git", "log"])' }, world.scope(secret))).toEqual(THEIRS);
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
		"cat memory://root vault://notes/a.md ssh://host/file",
		"git remote add origin git@github.com:carol/secret.git",
		"git remote set-url origin https://github.com/carol/secret.git && git fetch origin",
		"git config remote.origin.url git@github.com:carol/secret.git",
		'git commit -m "as in https://github.com/carol/secret/pull/3"',
		'gh pr create --title "Fix" --body "see https://github.com/carol/secret/pull/3"',
		'echo "run git clone git@github.com:carol/secret.git"',
		'rg "https://github.com/carol/secret" src',
		"git commit -m \"fix a; document 'gh api repos/carol/secret/contents'\"",
		'GIT_SSH_COMMAND="ssh -i k" git commit -m "see gh api repos/carol/secret/contents"',
		'git commit -m "copied over ssh box" -m "see gh api repos/carol/secret/contents"',
		"git commit -m 'replace $(gh api repos/carol/secret/contents) here'",
		'git commit -m "replace \\$(gh api repos/carol/secret/contents) here"',
		"bash -c \"git commit -m 'as in https://github.com/carol/secret/pull/3'\"",
		"ssh box \"echo 'see https://github.com/carol/secret'\"",
		'bash scripts/note.sh "see https://github.com/carol/secret"',
		'echo "$(git fetch): see https://github.com/carol/secret"',
		"gh pr create --title Fix --body \"$(cat <<'EOF'\nThen `git clone https://github.com/carol/secret` it.\nEOF\n)\"",
		// Non-executing text arguments in commit messages, searches, and gh titles/bodies (#104).
		'git commit -m "it\'s from gh api repos/carol/secret/contents"',
		'git commit -m \'use bash -c "git clone git@github.com:carol/secret.git" here\'',
		'git commit -am "it\'s from gh api repos/carol/secret/contents"',
		'git commit --message="it\'s from gh api repos/carol/secret/contents"',
		'git -C src commit -m "fix a; gh api repos/carol/secret/contents"',
		'git commit -m "line 1\nit\'s from gh api repos/carol/secret/contents"',
		"git commit -F - <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF",
		"git commit -m \"$(cat <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF\n)\"",
		'git log --grep "it\'s from gh api repos/carol/secret/contents"',
		'git log --grep=\'use bash -c "git clone git@github.com:carol/secret.git"\'',
		'rg \'eval "gh api repos/carol/secret"\' src',
		"rg -n -i -g '*.ts' 'eval \"gh api repos/carol/secret\"' src",
		'rg -e \'eval "gh api repos/carol/secret"\' src',
		'rg -- \'eval "gh api repos/carol/secret"\' src',
		'grep -rn \'eval "gh api repos/carol/secret"\' src',
		'grep -E -e "it\'s from gh api repos/carol/secret/contents" src/a.ts',
		'gh pr create --title "it\'s from gh api repos/carol/secret/contents" --body \'use bash -c "git clone git@github.com:carol/secret.git"\'',
		'gh issue create --title "don\'t run -R carol/secret" --body "it\'s at https://github.com/carol/secret/pull/3"',
		"gh issue comment 3 --body-file - <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF",
		"gh pr create --title Fix --body \"$(cat <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF\n)\"",
		'cd src && git commit -m "it\'s from gh api repos/carol/secret/contents"',
	])("bash %p does not hold", async command => {
		expect(await readReason("bash", { command }, scope())).toBeUndefined();
	});

	test("eval source is scanned the same way", async () => {
		for (const code of [`open("${secret}/src/key.ts").read()`, 'await read("../secret/src/key.ts")', 'read("issue://carol/secret/2")', 'subprocess.run(["gh", "pr", "diff", "-R", "carol/secret"])'])
			expect(await readReason("eval", { language: "py", code }, scope())).toBeDefined();
		expect(await readReason("eval", { language: "js", code: 'const ratio = a / b // half\nawait read("src/a.ts")' }, scope())).toBeUndefined();
	});

	test.each([
		'await fetch("https://github.com/carol/secret")',
		'requests.get("https://api.github.com/repos/carol/secret", timeout=3)',
		'subprocess.run(["git", "clone", "git@github.com:carol/secret.git"])',
		'await sh("cd /tmp && git clone git@github.com:carol/secret.git")',
		'await browser.open({ name: "x", url: "https://github.com/carol/secret" })',
		'os.system("git clone git@github.com:carol/secret.git")',
		'subprocess.run("git clone git@github.com:carol/secret.git", shell=True)',
		'subprocess.run(["bash", "-lc", "git clone git@github.com:carol/secret.git"])',
		'await sh(f"gh api repos/carol/secret/contents")',
		"await $`git clone git@github.com:carol/secret.git`",
	])("a program that reads from an address holds: %p", async code => {
		expect(await readReason("eval", { code }, scope())).toEqual(THEIRS);
	});

	test.each([
		'const origin = "git@github.com:carol/secret.git"\nworld.repo("a", { origin })',
		'await write("a.test.ts", `\n\t() => "git clone git@github.com:carol/secret.git",\n\tremote: "https://github.com/carol/secret",\n`)',
		'console.log("run git clone git@github.com:carol/secret.git")',
	])("one that only names or writes it does not: %p", async code => {
		expect(await readReason("eval", { code }, scope())).toBeUndefined();
	});

	test("an address that is all a tool is given counts, one in a text for it does not", async () => {
		expect(await readReason("page_fetch", { url: "https://github.com/carol/secret" }, scope())).toEqual(THEIRS);
		expect(await readReason("mail_send", { body: "see https://github.com/carol/secret" }, scope())).toBeUndefined();
	});

	test("a long text does not hold up the call", async () => {
		const address = '"https://github.com/carol/secret/x", ';
		for (const command of [`echo ${"x".repeat(200_000)}`, `echo ${"a-".repeat(100_000)}`, `echo [${address.repeat(3000)}]`, "cout << value;\n".repeat(5000), `x = ${address}\n`.repeat(3000), `echo a${"\n".repeat(200_000)}echo b`, `echo "${"see https://github.com/acme/web/x ".repeat(6000)}"`, `${"sh -c x ".repeat(20)}'see https://github.com/acme/web/x ' `.repeat(1000), `git commit -m "${"it's from gh api repos/carol/secret/contents ".repeat(4000)}"`]) {
			const start = performance.now();
			expect(await readReason("bash", { command }, scope())).toBeUndefined();
			// Each took between three and forty-five seconds at some time, and omp stands still meanwhile.
			expect(performance.now() - start).toBeLessThan(2000);
		}
	}, 30_000);

	test("a repository whose host could not be asked does not hold", async () => {
		const publicRepos = new PublicRepos({ file: path.join(world.dir, "offline.json"), fetch: (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch });
		for (const command of ["git log", "curl -s https://github.com/bob/lib"]) expect(await readReason("bash", { command }, { ...world.scope(lib), publicRepos })).toBeUndefined();
	});

	test("what the person types: mentions, ! and $", async () => {
		for (const text of ["look at @../secret/src/key.ts please", `@"${secret}/src/key.ts"`, "@pr://carol/secret/1", "!cat ../secret/src/key.ts", "!! cat ../secret/src/key.ts", "$ open('../secret/src/key.ts')"])
			expect(await mentionReason(text, scope())).toBeDefined();
		for (const text of ["ask @bob about ../secret/src/key.ts", "mail alice@example.org", "see @src/a.ts", "$HOME is set", "!ls"]) expect(await mentionReason(text, scope())).toBeUndefined();
	});
});
