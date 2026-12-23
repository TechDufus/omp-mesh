import { createReadStream, type Stats } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBranch, repoOf } from "@omp-mesh/protocol";

export interface Checkout {
	root: string;
	gitDir: string;
	commonDir: string;
	repos: string[];
	/** Those of `repos` that only a push goes to. */
	pushRepos: string[];
	/**
	 * Something cannot be judged: a url rewrite, an unreadable include, or an address that names no repository. "push" when only
	 * where it pushes to is affected.
	 */
	unclear: Doubt;
	branch?: string;
}

type Doubt = false | "push" | "config";

interface ConfigEntry {
	section: string;
	sub: string;
	key: string;
	value: string;
}

interface Repository {
	root: string;
	gitDir: string;
	commonDir: string;
}

interface Remotes {
	/** Remotes fetched from a named repository, whose tracking refs hold what that one has; and all the others. */
	published: string[];
	other: string[];
	/** Each repository named, and whether only pushes go there. */
	repos: Map<string, boolean>;
	/** How many addresses the configuration names, judged or not, and whether any is a repository's own. */
	addresses: number;
	named: boolean;
	unclear: Doubt;
}

const CONFIG_LIMIT = 1 << 20;
/** git's own limit on includes within includes. */
const INCLUDE_DEPTH = 10;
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

/** The file an `include.path` names, relative to the file that names it; undefined when that cannot be told. */
function includePath(from: string, value: string): string | undefined {
	// git's own installation, or another user's home.
	if (value.startsWith("%(") || /^~[^/]/.test(value)) return undefined;
	const target = expandHome(value);
	// Not normalized: `..` after a symlink is the filesystem's business, as it is git's.
	return path.isAbsolute(target) ? target : `${path.dirname(from)}/${target}`;
}

/**
 * Collects the entries of a configuration file and of what it includes; false when some of it cannot be read. An `includeIf` is
 * followed whatever its condition says: what it adds can only make a checkout more foreign.
 */
async function readConfig(file: string, into: ConfigEntry[], seen = new Set<string>(), depth = 0): Promise<boolean> {
	const text = await textOf(file);
	// git passes over a file that is not there.
	if (text === undefined) return true;
	if (text === null) return false;
	const { entries, ok } = parseConfig(text);
	let complete = ok;
	for (const entry of entries) {
		into.push(entry);
		const { section, sub, key, value } = entry;
		if (key !== "path" || !(section === "includeif" || (section === "include" && sub === ""))) continue;
		const target = includePath(file, value);
		if (target === undefined || depth === INCLUDE_DEPTH) {
			complete = false;
			continue;
		}
		const identity = path.join(await realish(path.dirname(target)), path.basename(target));
		if (seen.has(identity)) continue;
		seen.add(identity);
		if (!(await readConfig(target, into, seen, depth + 1))) complete = false;
	}
	return complete;
}

/** The path a remote's address names on this machine; undefined for a host, a transport helper or nothing. */
function localPath(address: string, root: string): string | undefined {
	if (address.startsWith("file://")) {
		try {
			return fileURLToPath(address);
		} catch {
			return undefined;
		}
	}
	// As git reads an address: a colon before the first slash makes it a host or a helper.
	if (address === "" || /^[^/]*:/.test(address)) return undefined;
	const target = expandHome(address);
	return path.isAbsolute(target) ? target : `${root}/${target}`;
}

async function commonDirOf(gitDir: string): Promise<string> {
	const common = await textOf(path.join(gitDir, "commondir"));
	return typeof common === "string" ? realish(path.resolve(gitDir, common.trim())) : gitDir;
}

/** Where a `.git` file points; undefined when it does not say. */
async function gitLink(file: string): Promise<string | undefined> {
	const text = await textOf(file);
	const link = typeof text === "string" ? /^gitdir:[ \t]*(.+?)\s*$/m.exec(text)?.[1] : undefined;
	return link === undefined ? undefined : realish(path.resolve(path.dirname(file), link));
}

/** The repository a local address leads to, looked for where git looks. */
async function repositoryAt(address: string): Promise<Repository | undefined> {
	const base = address.replace(/(?<=.)\/+$/, "");
	for (const suffix of ["/.git", "", ".git/.git", ".git"]) {
		const at = base + suffix;
		const info = await statOf(at);
		if (!info) continue;
		const gitDir = info.isFile() ? await gitLink(at) : await realish(at);
		if (gitDir === undefined || !(await statOf(path.join(gitDir, "HEAD")))) continue;
		const commonDir = await commonDirOf(gitDir);
		if (!looksBare(await readdir(commonDir).catch(() => []))) continue;
		return { root: suffix.endsWith("/.git") ? path.dirname(at) : gitDir, gitDir, commonDir };
	}
	return undefined;
}

/**
 * What a repository's configuration says it belongs to. A remote that is another repository on this machine, as ovnfs adds for
 * each of its checkouts, is judged by that one's remotes; `visited` ends the cycles.
 */
async function remotesOf({ root, gitDir, commonDir }: Repository, visited = new Set([commonDir])): Promise<Remotes> {
	const entries: ConfigEntry[] = [];
	const names = new Set<string>();
	const published = new Set<string>();
	const unpublished = new Set<string>();
	const addresses: { address: string; push: boolean }[] = [];
	const elsewhere: { address: string; push: boolean }[] = [];
	const repos = new Map<string, boolean>();
	let unclear: Doubt = false;
	const doubt = (push: boolean) => {
		if (!push) unclear = "config";
		else unclear ||= "push";
	};
	const found = (repo: string, push: boolean) => repos.set(repo, push && (repos.get(repo) ?? true));
	for (const file of [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")]) {
		if (!(await readConfig(file, entries))) doubt(false);
	}
	for (const { section, sub, key, value } of entries) {
		if (section === "url" && key === "insteadof") doubt(false);
		else if (section === "url" && key === "pushinsteadof") doubt(true);
		else if (section === "remote") {
			if (sub === "") {
				if (key === "pushdefault") elsewhere.push({ address: value, push: true });
				continue;
			}
			names.add(sub);
			if (key === "url" || key === "pushurl") addresses.push({ address: value, push: key === "pushurl" });
			if (key === "url") (repoOf(value) === undefined ? unpublished : published).add(sub);
			else if (key === "vcs") doubt(false);
		} else if (section === "branch" && (key === "remote" || key === "pushremote")) elsewhere.push({ address: value, push: key === "pushremote" });
	}
	// A branch may push to or pull from an address written where a remote's name belongs.
	for (const other of elsewhere) if (!names.has(other.address) && other.address !== "." && /[:/]/.test(other.address)) addresses.push(other);
	// The pre-config way to define a remote.
	for (const legacy of ["remotes", "branches"]) {
		try {
			if ((await readdir(path.join(commonDir, legacy))).length > 0) doubt(false);
		} catch {}
	}
	// What is fetched from first, so that a repository met twice is not taken for a mere push address.
	addresses.sort((a, b) => Number(a.push) - Number(b.push));
	let named = false;
	for (const { address, push } of addresses) {
		const repo = repoOf(address);
		if (repo !== undefined) {
			named = true;
			found(repo, push);
			continue;
		}
		const local = localPath(address, root);
		const target = local === undefined ? undefined : await repositoryAt(local);
		if (!target) {
			doubt(push);
			continue;
		}
		if (visited.has(target.commonDir)) continue;
		visited.add(target.commonDir);
		const theirs = await remotesOf(target, visited);
		// A repository that names nobody could be anyone's.
		if (theirs.unclear || theirs.addresses === 0) doubt(push);
		for (const [name, pushOnly] of theirs.repos) found(name, push || pushOnly);
	}
	const fetched = [...published].filter(name => !unpublished.has(name));
	return { published: fetched, other: [...names].filter(name => !fetched.includes(name)), repos, addresses: addresses.length, named, unclear };
}

async function checkoutAt(root: string, gitDir: string): Promise<Checkout> {
	const commonDir = await commonDirOf(gitDir);
	const head = await textOf(path.join(gitDir, "HEAD"));
	if (typeof head !== "string") return { root, gitDir, commonDir, repos: [], pushRepos: [], unclear: "config" };
	const remotes = await remotesOf({ root, gitDir, commonDir });
	const { repos } = remotes;
	// A directory on this machine adds to what a checkout is, but is never all of it: a private repository that pulls from a
	// project's clone would otherwise pass for the project.
	const unclear = !remotes.named && repos.size > 0 ? "config" : remotes.unclear;
	const pushRepos = [...repos].filter(([, pushOnly]) => pushOnly).map(([repo]) => repo);
	const branch = /^ref: refs\/heads\/(.+)$/.exec(head.trim())?.[1];
	return { root, gitDir, commonDir, repos: [...repos.keys()], pushRepos, unclear, ...(branch !== undefined && isBranch(branch) ? { branch } : {}) };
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
				const link = await gitLink(dotGit);
				if (link === undefined) return { root: dir, gitDir: dotGit, commonDir: dotGit, repos: [], pushRepos: [], unclear: "config" };
				return checkoutAt(dir, link);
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

/** Commits that tracking refs of remotes on a named repository point at. A local remote's refs hold what may never have left. */
async function trackingTips(checkout: Checkout): Promise<string[]> {
	const { published, other } = await remotesOf(checkout);
	const output = await git(checkout, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes"]);
	const tips = new Set<string>();
	const under = (ref: string, names: string[]) => names.some(name => ref.startsWith(`refs/remotes/${name}/`));
	for (const line of output?.split("\n") ?? []) {
		const [oid, ref] = line.split(" ");
		// `ovnfs/x` lies inside the refs of a remote called `ovnfs`.
		if (ref !== undefined && under(ref, published) && !under(ref, other)) tips.add(oid);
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

/**
 * Whether git could print something of this checkout that no published tracking ref reaches: a commit, also one only a stash or a
 * reflog still has, or a change not committed. A checkout that is merely behind its remote holds nothing of its own.
 */
export async function hasUnpublished(checkout: Checkout): Promise<boolean> {
	const tips = await trackingTips(checkout);
	if (tips.length === 0) return true;
	// Each answer is empty when there is nothing to report; a git that fails answers undefined, which is not.
	if ((await git(checkout, ["rev-list", "--max-count=1", "--all", "--reflog", "--stdin"], tips.map(tip => `^${tip}\n`).join(""))) !== "") return true;
	if ((await git(checkout, ["diff-index", "--cached", "--name-only", "HEAD", "--"])) !== "") return true;
	if ((await git(checkout, ["ls-files", "-z", "--others", "--exclude-standard"])) !== "") return true;
	const tracked = await git(checkout, ["ls-files", "-z", "--stage"]);
	if (tracked === undefined) return true;
	const algorithm = tips[0].length === 64 ? "sha256" : "sha1";
	// Compared by content here: `git status` would run whatever filters the repository configures.
	for (const line of tracked.split("\0")) {
		if (!line.startsWith("100")) continue;
		const full = path.join(checkout.root, line.slice(line.indexOf("\t") + 1));
		const info = await lstat(full).catch(() => undefined);
		if (!info) continue;
		if (!info.isFile() || (await blobId(full, info.size, algorithm)) !== line.split(" ", 2)[1]) return true;
	}
	return false;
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
