import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HoldScope } from "../src/hold";
import { PublicRepos } from "../src/public";

export interface World {
	/** A temporary directory holding everything, the controlled HOME included. */
	dir: string;
	home: string;
	git(cwd: string, ...args: string[]): string;
	/** A repository with one commit, which each remote's tracking ref contains. */
	repo(name: string, remotes?: Record<string, string>, files?: Record<string, string>): string;
	file(at: string, content?: string): string;
	/** A check of public repositories that answers from a fixed list and records what was asked. */
	publics(...repos: string[]): { publicRepos: PublicRepos; asked: string[] };
	scope(cwd: string, change?: Partial<HoldScope> & { public?: string[] }): HoldScope;
	dispose(): void;
}

export const advertisement = (): Response =>
	new Response("001e# service=git-upload-pack\n0000", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });

export function createWorld(): World {
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omp-mesh-test-")));
	const home = path.join(dir, "home");
	mkdirSync(home);
	const cleared = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT"];
	const saved = Object.fromEntries(["HOME", "GIT_CONFIG_NOSYSTEM", ...cleared].map(name => [name, process.env[name]]));
	for (const name of cleared) delete process.env[name];
	process.env.HOME = home;
	// The plugin reads the person's and the system's git configuration; a test reads neither.
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	let checks = 0;

	const world: World = {
		dir,
		home,
		git(cwd, ...args) {
			const result = Bun.spawnSync(["git", "-c", "protocol.file.allow=always", ...args], {
				cwd,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: home,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_AUTHOR_NAME: "Alice",
					GIT_AUTHOR_EMAIL: "alice@example.org",
					GIT_COMMITTER_NAME: "Alice",
					GIT_COMMITTER_EMAIL: "alice@example.org",
				},
			});
			if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
			return result.stdout.toString().trim();
		},
		file(at, content = "x\n") {
			const file = path.resolve(dir, at);
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, content);
			return file;
		},
		repo(name, remotes = {}, files = { "README.md": "hello\n" }) {
			const root = path.join(dir, name);
			mkdirSync(root, { recursive: true });
			world.git(root, "init", "-q", "-b", "main");
			for (const [file, content] of Object.entries(files)) world.file(path.join(root, file), content);
			world.git(root, "add", "-A");
			world.git(root, "commit", "-q", "-m", "first");
			for (const [remote, url] of Object.entries(remotes)) {
				world.git(root, "remote", "add", remote, url);
				world.git(root, "update-ref", `refs/remotes/${remote}/main`, "HEAD");
			}
			return root;
		},
		publics(...repos) {
			const asked: string[] = [];
			const fake = (async (input: string | URL | Request) => {
				const repo = String(input).replace(/^https:\/\//, "").replace(/\.git\/info\/refs.*$/, "");
				asked.push(repo);
				return repos.includes(repo) ? advertisement() : new Response("", { status: 401 });
			}) as typeof fetch;
			return { publicRepos: new PublicRepos({ file: path.join(dir, `public-${checks++}.json`), fetch: fake }), asked };
		},
		scope(cwd, change = {}) {
			const { public: open = [], ...rest } = change;
			return {
				cwd,
				repos: { "github.com/acme/web": ["web"] },
				allowed: [],
				publicRepos: world.publics(...open).publicRepos,
				ownRoots: [],
				transcriptAllowed: () => false,
				...rest,
			};
		},
		dispose() {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return world;
}
