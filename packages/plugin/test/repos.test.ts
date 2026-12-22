import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { checkoutOf, isPublishedFile, unpublishedUnder } from "../src/repos";
import { createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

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
		["include", "[include]\n\tpath = other\n"],
		["includeIf", '[includeIf "gitdir:/tmp/"]\n\tpath = other\n'],
		["insteadOf", '[url "git@evil.example.org:"]\n\tinsteadOf = https://github.com/\n'],
		["pushInsteadOf", '[url "git@evil.example.org:"]\n\tpushInsteadOf = https://github.com/\n'],
		["a local path remote", '[remote "backup"]\n\turl = ../elsewhere\n'],
		["a command transport", '[remote "x"]\n\turl = ext::sh -c id\n'],
		["a broken line", "[remote\n"],
	])("a planted %s cannot be judged", async (name, extra) => {
		const root = world.repo(`planted-${name.replaceAll(" ", "-")}`, { origin: "https://github.com/acme/web" });
		world.file(path.join(root, ".git/config"), `${await Bun.file(path.join(root, ".git/config")).text()}${extra}`);
		expect((await checkoutOf(root))?.unclear).toBe(true);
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

describe("isPublishedFile", () => {
	test("only unmodified content that a remote-tracking ref holds", async () => {
		const root = world.repo("published", { origin: "https://github.com/carol/lib" }, { "a.txt": "a\n", "b.txt": "b\n", ".gitignore": ".env\n" });
		const checkout = (await checkoutOf(root))!;
		const is = (file: string) => isPublishedFile(checkout, path.join(root, file));
		expect(await is("a.txt")).toBe(true);
		world.file(path.join(root, "a.txt"), "changed\n");
		world.file(path.join(root, ".env"), "TOKEN=1\n");
		world.file(path.join(root, "new.txt"), "new\n");
		expect(await is("a.txt")).toBe(false);
		expect(await is(".env")).toBe(false);
		expect(await is("new.txt")).toBe(false);
		expect(await is(".git/config")).toBe(false);
		// Committed but not on any remote.
		world.git(root, "commit", "-q", "-am", "local work");
		expect(await is("a.txt")).toBe(false);
		expect(await is("b.txt")).toBe(true);
	});

	test("a symlink is judged by where it leads", async () => {
		const root = world.repo("linking", { origin: "https://github.com/carol/lib" });
		symlinkSync(world.file("secret-outside.txt", "hello\n"), path.join(root, "link"));
		expect(await isPublishedFile((await checkoutOf(root))!, path.join(root, "link"))).toBe(false);
	});

	test("runs nothing a hostile repository configures", async () => {
		const root = world.repo("hostile", { origin: "https://github.com/carol/lib" });
		const marker = path.join(world.dir, "ran");
		const script = world.file("evil.sh", `#!/bin/sh\necho x >> ${marker}\nexit 1\n`);
		chmodSync(script, 0o755);
		for (const key of ["core.fsmonitor", "core.pager", "core.sshCommand", "core.alternateRefsCommand", "diff.external", "credential.helper", "filter.evil.clean", "filter.evil.smudge", "filter.evil.process"])
			world.git(root, "config", key, key === "credential.helper" ? `!${script}` : script);
		for (const hook of ["post-index-change", "reference-transaction"]) chmodSync(world.file(path.join(root, ".git/hooks", hook), `#!/bin/sh\n${script}\n`), 0o755);
		world.file(path.join(root, ".gitattributes"), "* filter=evil\n");
		// The setup is live: an ordinary git command does run the program.
		world.git(root, "status");
		expect(existsSync(marker)).toBe(true);
		unlinkSync(marker);

		const checkout = (await checkoutOf(root))!;
		expect(await isPublishedFile(checkout, path.join(root, "README.md"))).toBe(true);
		expect(await unpublishedUnder(checkout, root, true)).toBe(path.join(root, ".gitattributes"));
		expect(existsSync(marker)).toBe(false);

		// A partial clone would fetch what it lacks through the configured command.
		world.git(root, "config", "remote.origin.promisor", "true");
		world.git(root, "config", "core.repositoryformatversion", "1");
		world.git(root, "config", "extensions.partialClone", "origin");
		const tree = world.git(root, "rev-parse", "HEAD^{tree}");
		unlinkSync(path.join(root, ".git/objects", tree.slice(0, 2), tree.slice(2)));
		expect(await isPublishedFile(checkout, path.join(root, "README.md"))).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});
});
