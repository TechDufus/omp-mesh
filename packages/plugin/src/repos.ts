import { createReadStream, type Stats } from "node:fs";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isBranch, repoOf } from "@omp-mesh/protocol";

export interface Checkout {
	root: string;
	gitDir: string;
	commonDir: string;
	repos: string[];
	/** A remote that names no repository, an include or a url rewrite: cannot be judged. */
	unclear: boolean;
	branch?: string;
}

interface ConfigEntry {
	section: string;
	sub: string;
	key: string;
	value: string;
}

interface Remotes {
	names: string[];
	repos: string[];
	unclear: boolean;
}

const CONFIG_LIMIT = 1 << 20;
const GIT_TIMEOUT_MS = 10_000;

export const homeDir = (): string => process.env.HOME || homedir();

export function expandHome(text: string): string {
	if (text === "~") return homeDir();
	return text.startsWith("~/") ? path.join(homeDir(), text.slice(2)) : text;
}

export function isInside(file: string, dir: string): boolean {
	return file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

export async function statOf(file: string): Promise<Stats | undefined> {
	try {
		return await stat(file);
	} catch {
		return undefined;
	}
}

/** The absolute path with every symlink that exists resolved, also a dangling one; missing parts are kept. */
export async function realish(file: string, depth = 0): Promise<string> {
	const absolute = path.resolve(file);
	try {
		return await realpath(absolute);
	} catch {
		const parent = path.dirname(absolute);
		if (parent === absolute || depth > 40) return absolute;
		try {
			const target = await readlink(absolute);
			return await realish(path.resolve(parent, target), depth + 1);
		} catch {
			return path.join(await realish(parent, depth + 1), path.basename(absolute));
		}
	}
}

async function textOf(file: string): Promise<string | undefined | null> {
	try {
		const info = await stat(file);
		if (!info.isFile() || info.size > CONFIG_LIMIT) return null;
		return await readFile(file, "utf8");
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
	}
}

/** git's configuration syntax; `ok` is false where git would refuse the file. */
function parseConfig(text: string): { entries: ConfigEntry[]; ok: boolean } {
	const entries: ConfigEntry[] = [];
	const source = text.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
	let at = 0;
	let section = "";
	let sub = "";
	const fail = { entries, ok: false };
	const toLineEnd = () => {
		while (at < source.length && source[at] !== "\n") at++;
	};
	while (at < source.length) {
		const char = source[at];
		if (/\s/.test(char)) at++;
		else if (char === "#" || char === ";") toLineEnd();
		else if (char === "[") {
			const header = /\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:\\.|[^"\\\n])*)")?\]/y;
			header.lastIndex = at;
			const match = header.exec(source);
			if (!match) return fail;
			const [name, ...rest] = match[1].toLowerCase().split(".");
			section = name;
			sub = match[2] === undefined ? rest.join(".") : match[2].replace(/\\(.)/g, "$1");
			at = header.lastIndex;
		} else {
			const name = /([A-Za-z][A-Za-z0-9-]*)[ \t]*/y;
			name.lastIndex = at;
			const match = name.exec(source);
			if (!match || section === "") return fail;
			at = name.lastIndex;
			let value = "true";
			if (source[at] === "=") {
				at++;
				value = "";
				let quoted = false;
				let kept = 0;
				while (at < source.length && source[at] !== "\n") {
					let next = source[at++];
					if (next === '"') {
						quoted = !quoted;
						kept = value.length;
						continue;
					}
					if (!quoted && (next === "#" || next === ";")) {
						toLineEnd();
						break;
					}
					if (next === "\\") {
						const escaped = source[at++];
						if (escaped === "\n") continue;
						if (escaped === "n") next = "\n";
						else if (escaped === "t") next = "\t";
						else if (escaped === "b") next = "\b";
						else if (escaped === '"' || escaped === "\\") next = escaped;
						else return fail;
						value += next;
						kept = value.length;
						continue;
					}
					if (!quoted && /\s/.test(next)) {
						if (value !== "") value += next;
						continue;
					}
					value += next;
					kept = value.length;
				}
				if (quoted) return fail;
				value = value.slice(0, kept);
			} else if (source[at] !== undefined && source[at] !== "\n" && source[at] !== "#" && source[at] !== ";") return fail;
			entries.push({ section, sub, key: match[1].toLowerCase(), value });
		}
	}
	return { entries, ok: true };
}

async function remotesOf(gitDir: string, commonDir: string): Promise<Remotes> {
	const names = new Set<string>();
	const repos = new Set<string>();
	const elsewhere: string[] = [];
	let unclear = false;
	const add = (url: string) => {
		const repo = repoOf(url);
		if (repo === undefined) unclear = true;
		else repos.add(repo);
	};
	for (const file of [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")]) {
		const text = await textOf(file);
		if (text === undefined) continue;
		if (text === null) {
			unclear = true;
			continue;
		}
		const { entries, ok } = parseConfig(text);
		if (!ok) unclear = true;
		for (const { section, sub, key, value } of entries) {
			if (section === "include" || section === "includeif") unclear = true;
			else if (section === "url" && (key === "insteadof" || key === "pushinsteadof")) unclear = true;
			else if (section === "remote") {
				if (sub === "") {
					if (key === "pushdefault") elsewhere.push(value);
					continue;
				}
				names.add(sub);
				if (key === "url" || key === "pushurl") add(value);
				else if (key === "vcs") unclear = true;
			} else if (section === "branch" && (key === "remote" || key === "pushremote")) elsewhere.push(value);
		}
	}
	// A branch may push to or pull from an address written where a remote's name belongs.
	for (const value of elsewhere) if (!names.has(value) && value !== "." && /[:/]/.test(value)) add(value);
	// The pre-config way to define a remote.
	for (const legacy of ["remotes", "branches"]) {
		try {
			if ((await readdir(path.join(commonDir, legacy))).length > 0) unclear = true;
		} catch {}
	}
	return { names: [...names], repos: [...repos], unclear };
}

async function checkoutAt(root: string, gitDir: string): Promise<Checkout> {
	const common = await textOf(path.join(gitDir, "commondir"));
	const commonDir = typeof common === "string" ? await realish(path.resolve(gitDir, common.trim())) : gitDir;
	const head = await textOf(path.join(gitDir, "HEAD"));
	if (typeof head !== "string") return { root, gitDir, commonDir, repos: [], unclear: true };
	const { repos, unclear } = await remotesOf(gitDir, commonDir);
	const branch = /^ref: refs\/heads\/(.+)$/.exec(head.trim())?.[1];
	return { root, gitDir, commonDir, repos, unclear, ...(branch !== undefined && isBranch(branch) ? { branch } : {}) };
}

/** Whether a directory with these entries is itself a repository, as a bare one is. */
export function looksBare(names: readonly string[]): boolean {
	return names.includes("HEAD") && names.includes("objects") && names.includes("refs") && names.includes("config");
}

/** The nearest enclosing checkout of a file or directory, which need not exist. */
export async function checkoutOf(target: string): Promise<Checkout | undefined> {
	let dir = await realish(target);
	for (;;) {
		const info = await statOf(dir);
		if (info?.isDirectory()) {
			const dotGit = path.join(dir, ".git");
			const entry = await statOf(dotGit);
			if (entry?.isDirectory()) {
				if (await statOf(path.join(dotGit, "HEAD"))) return checkoutAt(dir, await realish(dotGit));
			} else if (entry?.isFile()) {
				const text = await textOf(dotGit);
				const link = typeof text === "string" ? /^gitdir:[ \t]*(.+?)\s*$/m.exec(text)?.[1] : undefined;
				if (link === undefined) return { root: dir, gitDir: dotGit, commonDir: dotGit, repos: [], unclear: true };
				return checkoutAt(dir, await realish(path.resolve(dir, link)));
			} else if (path.basename(dir) !== ".git" && (await statOf(path.join(dir, "HEAD")))) {
				const names = await readdir(dir).catch(() => []);
				if (looksBare(names)) return checkoutAt(dir, dir);
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * git on a repository that may be hostile: nothing its configuration names may run. No user or system configuration, no transport, so no
 * lazy fetch either, and only plumbing that applies no filters.
 */
async function git(checkout: Checkout, args: string[], input?: string): Promise<string | undefined> {
	const command = ["git", "--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false"];
	try {
		const child = Bun.spawn([...command, "-c", "protocol.allow=never", ...args], {
			cwd: checkout.root,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: "/nonexistent",
				XDG_CONFIG_HOME: "/nonexistent",
				LC_ALL: "C",
				GIT_DIR: checkout.gitDir,
				GIT_WORK_TREE: checkout.root,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
				GIT_NO_REPLACE_OBJECTS: "1",
				GIT_TERMINAL_PROMPT: "0",
				GIT_OPTIONAL_LOCKS: "0",
			},
			stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
			stdout: "pipe",
			stderr: "ignore",
			timeout: GIT_TIMEOUT_MS,
		});
		const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		return code === 0 ? output : undefined;
	} catch {
		return undefined;
	}
}

/** Commits that configured remotes' tracking refs point at. */
async function trackingTips(checkout: Checkout): Promise<string[]> {
	const { names } = await remotesOf(checkout.gitDir, checkout.commonDir);
	const output = await git(checkout, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes"]);
	const tips = new Set<string>();
	for (const line of output?.split("\n") ?? []) {
		const [oid, ref] = line.split(" ");
		if (ref !== undefined && names.some(name => ref.startsWith(`refs/remotes/${name}/`))) tips.add(oid);
	}
	return [...tips];
}

async function blobId(file: string, size: number, algorithm: "sha1" | "sha256"): Promise<string | undefined> {
	const hasher = new Bun.CryptoHasher(algorithm);
	hasher.update(`blob ${size}\0`);
	try {
		for await (const chunk of createReadStream(file)) hasher.update(chunk);
	} catch {
		return undefined;
	}
	return hasher.digest("hex");
}

/** The first of these files, relative to the root, whose content no tracking ref holds at that path. */
async function firstUnpublished(checkout: Checkout, files: readonly string[]): Promise<string | undefined> {
	if (files.length === 0) return undefined;
	const tips = await trackingTips(checkout);
	if (tips.length === 0) return files[0];
	const algorithm = tips[0].length === 64 ? "sha256" : "sha1";
	const pending = new Map<string, string>();
	for (const file of files) {
		const full = path.join(checkout.root, file);
		const info = await statOf(full);
		// A tracked file that is gone has no content to leak.
		if (!info?.isFile()) continue;
		const oid = await blobId(full, info.size, algorithm);
		if (oid === undefined || file.includes("\n")) return file;
		pending.set(file, oid);
	}
	// One batch per tip: most files are on the first, so the others are asked only about what is left.
	for (const tip of tips) {
		if (pending.size === 0) return undefined;
		const asked = [...pending.keys()];
		const output = await git(checkout, ["cat-file", "--batch-check=%(objectname)"], asked.map(file => `${tip}:${file}\n`).join(""));
		if (output === undefined) break;
		const answers = output.split("\n");
		for (const [index, file] of asked.entries()) if (answers[index] === pending.get(file)) pending.delete(file);
	}
	return pending.keys().next().value;
}

/** Unmodified content that a remote-tracking ref contains. */
export async function isPublishedFile(checkout: Checkout, file: string): Promise<boolean> {
	const real = await realish(file);
	if (!isInside(real, checkout.root) || isInside(real, checkout.gitDir) || isInside(real, checkout.commonDir)) return false;
	if (!(await statOf(real))?.isFile()) return false;
	return (await firstUnpublished(checkout, [path.relative(checkout.root, real)])) === undefined;
}

/** For a search of `dir`: the first file it would see that is not published; `dir` itself when that cannot be told. */
export async function unpublishedUnder(checkout: Checkout, dir: string, includeIgnored: boolean): Promise<string | undefined> {
	if (isInside(dir, checkout.gitDir) || isInside(dir, checkout.commonDir)) return dir;
	const scope = path.relative(checkout.root, dir) || ".";
	const tracked = await git(checkout, ["--literal-pathspecs", "ls-files", "-z", "--stage", "--", scope]);
	const others = await git(checkout, ["--literal-pathspecs", "ls-files", "-z", "--others", "--exclude-standard", "--", scope]);
	const ignored = includeIgnored
		? await git(checkout, ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", scope])
		: "";
	if (tracked === undefined || others === undefined || ignored === undefined) return dir;
	// A trailing slash is a nested repository, which is judged as one.
	const untracked = `${others}${ignored}`.split("\0").find(file => file !== "" && !file.endsWith("/"));
	if (untracked !== undefined) return path.join(checkout.root, untracked);
	const files = new Set<string>();
	for (const line of tracked.split("\0")) {
		// Symlinks and submodules hold no file content of this repository.
		if (line.startsWith("100")) files.add(line.slice(line.indexOf("\t") + 1));
	}
	const first = await firstUnpublished(checkout, [...files]);
	return first === undefined ? undefined : path.join(checkout.root, first);
}
