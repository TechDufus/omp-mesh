import { readdirSync, readFileSync, readlinkSync, realpathSync, type Stats, statSync } from "node:fs";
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
	/** Something cannot be judged: an unreadable include, or an address that names no repository. "push" when only pushing is affected. */
	unclear: Doubt;
	/**
	 * That may be a repository of somebody else. Not when it is one on this machine which names nobody: like a checkout without
	 * a remote, that is the person's own, though it still does not say what this one belongs to.
	 */
	anyones: boolean;
	branch?: string;
}

type Doubt = false | "push" | "config";

interface ConfigEntry {
	section: string;
	sub: string;
	key: string;
	value: string;
}

/**
 * A setting git may read for a repository. `own` is from the repository's files, which can only make it more foreign; `certain` is
 * false behind an `includeIf` that may not apply.
 */
interface Setting extends ConfigEntry {
	own: boolean;
	certain: boolean;
}

interface Reading {
	settings: Setting[];
	complete: boolean;
	gitDir: string;
	branch: string | undefined;
}

/** A `url.<base>.insteadOf`; `certain` when git is sure to apply it and it is not the repository's own doing. */
interface Rewrite {
	base: string;
	prefix: string;
	certain: boolean;
}

interface Repository {
	root: string;
	gitDir: string;
	commonDir: string;
}

interface Remotes {
	/** Each repository named, and whether only pushes go there. */
	repos: Map<string, boolean>;
	/** How many addresses the configuration names, judged or not, and whether any is a repository's own. */
	addresses: number;
	named: boolean;
	unclear: Doubt;
	anyones: boolean;
}

const CONFIG_LIMIT = 1 << 20;
/** git's own limit on includes within includes. */
const INCLUDE_DEPTH = 10;
const HEADER_RE = /\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:\\.|[^"\\\n])*)")?\]/y;
const KEY_RE = /([A-Za-z][A-Za-z0-9-]*)[ \t]*/y;

const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;

function fileStampSync(file: string): string {
	try {
		const info = statSync(file, { throwIfNoEntry: false, bigint: true });
		return info ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : "-";
	} catch {
		return "-";
	}
}

interface CachedCheckout {
	envKey: string;
	stamps: [string, string][];
	checkout: Checkout;
}

const CHECKOUT_CACHE_MAX = 128;
const checkoutCache = new Map<string, CachedCheckout>();

function gitEnvKey(): string {
	const env = process.env;
	return `${env.GIT_CONFIG_NOSYSTEM ?? ""}\0${env.GIT_CONFIG_SYSTEM ?? ""}\0${env.GIT_CONFIG_GLOBAL ?? ""}\0${env.XDG_CONFIG_HOME ?? ""}\0${homeDir()}\0${env.GIT_CONFIG_COUNT ?? ""}`;
}

export const homeDir = (): string => process.env.HOME || homedir();

export function expandHome(text: string): string {
	if (text === "~") return homeDir();
	return text.startsWith("~/") ? path.join(homeDir(), text.slice(2)) : text;
}

export function isInside(file: string, dir: string): boolean {
	return file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

export function statOfSync(file: string): Stats | undefined {
	try {
		return statSync(file, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

export async function statOf(file: string): Promise<Stats | undefined> {
	return statOfSync(file);
}

/** The absolute path with every symlink that exists resolved, also a dangling one; missing parts are kept. */
export function realishSync(file: string, depth = 0): string {
	const absolute = path.resolve(file);
	try {
		return realpathSync(absolute);
	} catch {
		const parent = path.dirname(absolute);
		if (parent === absolute || depth > 40) return absolute;
		try {
			const target = readlinkSync(absolute);
			return realishSync(path.resolve(parent, target), depth + 1);
		} catch {
			return path.join(realishSync(parent, depth + 1), path.basename(absolute));
		}
	}
}

export async function realish(file: string, depth = 0): Promise<string> {
	return realishSync(file, depth);
}

function textOfSync(file: string): string | undefined | null {
	try {
		const info = statSync(file, { throwIfNoEntry: false });
		if (!info) return undefined;
		if (!info.isFile() || info.size > CONFIG_LIMIT) return null;
		return readFileSync(file, "utf8");
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
	}
}

async function textOf(file: string): Promise<string | undefined | null> {
	return textOfSync(file);
}

/** git's configuration syntax; `ok` is false where git would refuse the file. */
function parseConfig(text: string): { entries: ConfigEntry[]; ok: boolean } {
	const entries: ConfigEntry[] = [];
	const source = text.includes("\r") || text.charCodeAt(0) === 0xfeff ? text.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "") : text;
	const len = source.length;
	let at = 0;
	let section = "";
	let sub = "";
	const fail = { entries, ok: false };
	const toLineEnd = () => {
		while (at < len && source.charCodeAt(at) !== 10) at++;
	};
	while (at < len) {
		const code = source.charCodeAt(at);
		if (isSpace(code)) at++;
		else if (code === 35 || code === 59) toLineEnd();
		else if (code === 91) {
			HEADER_RE.lastIndex = at;
			const match = HEADER_RE.exec(source);
			if (!match) return fail;
			const [name, ...rest] = match[1].toLowerCase().split(".");
			section = name;
			sub = match[2] === undefined ? rest.join(".") : match[2].replace(/\\(.)/g, "$1");
			at = HEADER_RE.lastIndex;
		} else {
			KEY_RE.lastIndex = at;
			const match = KEY_RE.exec(source);
			if (!match || section === "") return fail;
			at = KEY_RE.lastIndex;
			let value = "true";
			if (source.charCodeAt(at) === 61) {
				at++;
				value = "";
				let quoted = false;
				let kept = 0;
				while (at < len && source.charCodeAt(at) !== 10) {
					let next = source[at++];
					const nextCode = next.charCodeAt(0);
					if (nextCode === 34) {
						quoted = !quoted;
						kept = value.length;
						continue;
					}
					if (!quoted && (nextCode === 35 || nextCode === 59)) {
						toLineEnd();
						break;
					}
					if (nextCode === 92) {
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
					if (!quoted && isSpace(nextCode)) {
						if (value !== "") value += next;
						continue;
					}
					value += next;
					kept = value.length;
				}
				if (quoted) return fail;
				value = value.slice(0, kept);
			} else if (at < len && source.charCodeAt(at) !== 10 && source.charCodeAt(at) !== 35 && source.charCodeAt(at) !== 59) return fail;
			entries.push({ section, sub, key: match[1].toLowerCase(), value });
		}
	}
	return { entries, ok: true };
}

/** The file an `include.path` names, relative to the file that names it; undefined when that cannot be told. */
function includePath(from: string | undefined, value: string): string | undefined {
	// git's own installation, or another user's home.
	if (value.startsWith("%(") || /^~[^/]/.test(value)) return undefined;
	const target = expandHome(value);
	if (path.isAbsolute(target)) return target;
	// Not normalized: `..` after a symlink is the filesystem's business, as it is git's. The environment has no directory.
	return from === undefined ? undefined : `${path.dirname(from)}/${target}`;
}

/** Whether git reads what an `includeIf` names; undefined when that cannot be told here. */
async function conditionHolds(condition: string, file: string | undefined, { gitDir, branch }: Reading): Promise<boolean | undefined> {
	const match = /^(gitdir|gitdir\/i|onbranch):(.+)$/.exec(condition);
	// Bun's globs read braces and backslashes differently than git.
	if (!match || /[\\{}]/.test(match[2])) return undefined;
	const kind = match[1];
	let pattern = match[2].endsWith("/") ? `${match[2]}**` : match[2];
	if (kind === "onbranch") return branch !== undefined && new Bun.Glob(pattern).match(branch);
	if (pattern.startsWith("~/")) pattern = expandHome(pattern);
	else if (pattern.startsWith("./")) {
		if (file === undefined) return undefined;
		pattern = `${path.dirname(await realish(file))}/${pattern.slice(2)}`;
	} else if (!path.isAbsolute(pattern)) pattern = `**/${pattern}`;
	const patterns = [pattern];
	// The git directory is compared with every symlink resolved, so the pattern's fixed part is offered that way too.
	const wild = pattern.search(/[*?[]/);
	const fixed = pattern.slice(0, pattern.lastIndexOf("/", wild < 0 ? pattern.length : wild));
	if (path.isAbsolute(fixed)) patterns.push((await realish(fixed)) + pattern.slice(fixed.length));
	const fold = kind === "gitdir/i" ? (text: string) => text.toLowerCase() : (text: string) => text;
	return patterns.some(one => new Bun.Glob(fold(one)).match(fold(gitDir)));
}

/** Takes one setting, and what it includes. */
async function take(reading: Reading, entry: ConfigEntry, file: string | undefined, own: boolean, certain: boolean, seen: Set<string>, depth: number): Promise<void> {
	reading.settings.push({ ...entry, own, certain });
	const { section, sub, key, value } = entry;
	if (key !== "path" || !(section === "includeif" || (section === "include" && sub === ""))) return;
	const applies = section === "include" ? true : await conditionHolds(sub, file, reading);
	// git reads no file whose condition fails. The repository's own are counted regardless: they only add, and branches change.
	if (applies === false && !own) return;
	const target = includePath(file, value);
	if (target === undefined || depth === INCLUDE_DEPTH) {
		reading.complete = false;
		return;
	}
	const identity = path.join(await realish(path.dirname(target)), path.basename(target));
	if (seen.has(identity)) return;
	seen.add(identity);
	await readConfig(reading, target, own, certain && applies === true, seen, depth + 1);
}

async function readConfig(reading: Reading, file: string, own: boolean, certain = true, seen = new Set<string>(), depth = 0): Promise<void> {
	const text = await textOf(file);
	// git passes over a file that is not there.
	if (text === undefined) return;
	if (text === null) {
		reading.complete = false;
		return;
	}
	const { entries, ok } = parseConfig(text);
	if (!ok) reading.complete = false;
	for (const entry of entries) await take(reading, entry, file, own, certain, seen, depth);
}

/** The system's and the person's configuration files, as git picks them from the environment. */
function userConfigFiles(): string[] {
	const env = process.env;
	const system = /^(?:0|false|no|off)?$/i.test(env.GIT_CONFIG_NOSYSTEM ?? "") ? [env.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig"] : [];
	const global =
		env.GIT_CONFIG_GLOBAL !== undefined
			? [env.GIT_CONFIG_GLOBAL]
			: [path.join(env.XDG_CONFIG_HOME || path.join(homeDir(), ".config"), "git/config"), path.join(homeDir(), ".gitconfig")];
	// `/dev/null` is how a configuration is switched off.
	return [...system, ...global].filter(file => file !== "" && file !== "/dev/null");
}

/** `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, which git reads like a configuration file. */
async function readEnvConfig(reading: Reading): Promise<void> {
	const count = Number(process.env.GIT_CONFIG_COUNT || 0);
	if (!Number.isInteger(count) || count < 0 || count > 1000) {
		reading.complete = false;
		return;
	}
	const seen = new Set<string>();
	for (let at = 0; at < count; at++) {
		const name = process.env[`GIT_CONFIG_KEY_${at}`];
		const value = process.env[`GIT_CONFIG_VALUE_${at}`];
		const parts = /^([^.]+)(?:\.(.*))?\.([^.]+)$/s.exec(name ?? "");
		if (!parts || value === undefined) {
			reading.complete = false;
			continue;
		}
		await take(reading, { section: parts[1].toLowerCase(), sub: parts[2] ?? "", key: parts[3].toLowerCase(), value }, undefined, false, true, seen, 0);
	}
}

/** What an address may stand for once rewritten; `keep` adds the address itself where no rewrite is sure to apply. */
function rewritten(address: string, rules: readonly Rewrite[], keep: boolean): string[] {
	const matching = rules.filter(rule => address.startsWith(rule.prefix));
	// git applies the longest prefix. A rule it may not be using is followed beside what happens without it.
	const least = Math.max(-1, ...matching.filter(rule => rule.certain).map(rule => rule.prefix.length));
	const results = matching.filter(rule => rule.prefix.length >= least).map(rule => rule.base + address.slice(rule.prefix.length));
	if (least < 0 && keep) results.push(address);
	return results;
}

/** Object directories a repository borrows from; `null` for one that cannot be told. */
async function alternatesOf(commonDir: string): Promise<(string | null)[]> {
	const objects = await realish(path.join(commonDir, "objects"));
	const text = await textOf(path.join(objects, "info/alternates"));
	if (typeof text !== "string") return text === null ? [null] : [];
	const lines = text.split("\n").filter(line => line !== "" && !line.startsWith("#"));
	return lines.map(line => (line.startsWith('"') ? null : path.resolve(objects, line)));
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
		const info = statOfSync(at);
		if (!info) continue;
		const gitDir = info.isFile() ? await gitLink(at) : realishSync(at);
		if (gitDir === undefined || !statOfSync(path.join(gitDir, "HEAD"))) continue;
		const commonDir = await commonDirOf(gitDir);
		let names: string[] = [];
		try {
			names = readdirSync(commonDir);
		} catch {}
		if (!looksBare(names)) continue;
		return { root: path.basename(at) === ".git" ? path.dirname(at) : gitDir, gitDir, commonDir };
	}
	return undefined;
}

/** An address as the configuration spells it. */
interface Spelled {
	address: string;
	/** An explicit `pushurl`, or else whether only pushes use it. */
	pushurl: boolean;
	push: boolean;
	own: boolean;
	name?: string;
}

/**
 * What the configuration git would read says a repository belongs to. Another repository on this machine that is a remote of it, as
 * ovnfs adds for each of its checkouts, or that it borrows objects from, is judged by that one's remotes; `visited` ends the cycles.
 */
async function remotesOf({ root, gitDir, commonDir }: Repository, visited = new Set([commonDir]), knownHead?: string, deps?: Set<string>): Promise<Remotes> {
	const userFiles = userConfigFiles();
	const repoFiles = [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")];
	const headFile = path.join(gitDir, "HEAD");
	const remotesDir = path.join(commonDir, "remotes");
	const branchesDir = path.join(commonDir, "branches");
	const alternatesFile = path.join(commonDir, "objects/info/alternates");
	if (deps) {
		deps.add(headFile);
		for (const f of userFiles) deps.add(f);
		for (const f of repoFiles) deps.add(f);
		deps.add(remotesDir);
		deps.add(branchesDir);
		deps.add(alternatesFile);
	}
	const head = knownHead !== undefined ? knownHead : textOfSync(headFile);
	const userTexts = userFiles.map(textOfSync);
	const repoTexts = repoFiles.map(textOfSync);
	const hasLegacy = (dir: string): boolean => {
		if (!statOfSync(dir)?.isDirectory()) return false;
		try {
			return readdirSync(dir).length > 0;
		} catch {
			return false;
		}
	};
	const alternates = await alternatesOf(commonDir);
	const reading: Reading = { settings: [], complete: true, gitDir, branch: typeof head === "string" ? /^ref: refs\/heads\/(.+)$/.exec(head.trim())?.[1] : undefined };
	const feed = async (file: string, text: string | undefined | null, own: boolean) => {
		if (text === undefined) return;
		if (text === null) {
			reading.complete = false;
			return;
		}
		const { entries, ok } = parseConfig(text);
		if (!ok) reading.complete = false;
		const seen = new Set<string>();
		for (const entry of entries) {
			if (deps && entry.key === "path" && (entry.section === "includeif" || (entry.section === "include" && entry.sub === ""))) {
				const target = includePath(file, entry.value);
				if (target !== undefined) deps.add(target);
			}
			await take(reading, entry, file, own, true, seen, 0);
		}
	};
	for (let i = 0; i < userFiles.length; i++) await feed(userFiles[i], userTexts[i], false);
	await readEnvConfig(reading);
	for (let i = 0; i < repoFiles.length; i++) await feed(repoFiles[i], repoTexts[i], true);

	const names = new Set<string>();
	const spelled: Spelled[] = [];
	const elsewhere: Spelled[] = [];
	const insteadOf: Rewrite[] = [];
	const pushInsteadOf: Rewrite[] = [];
	const pushurls = new Set<string>();
	const repos = new Map<string, boolean>();
	let unclear: Doubt = false;
	let anyones = false;
	const doubt = (push: boolean, own = false) => {
		if (!push) unclear = "config";
		else unclear ||= "push";
		anyones ||= !own;
	};
	const found = (repo: string, push: boolean) => repos.set(repo, push && (repos.get(repo) ?? true));
	if (!reading.complete) doubt(false);
	for (const { section, sub, key, value, own, certain } of reading.settings) {
		if (section === "url" && (key === "insteadof" || key === "pushinsteadof")) {
			(key === "insteadof" ? insteadOf : pushInsteadOf).push({ base: sub, prefix: value, certain: certain && !own });
		} else if (section === "remote") {
			if (sub === "") {
				if (key === "pushdefault") elsewhere.push({ address: value, pushurl: false, push: true, own });
				continue;
			}
			names.add(sub);
			if (key === "url" || key === "pushurl") spelled.push({ address: value, pushurl: key === "pushurl", push: false, own, name: sub });
			if (key === "pushurl" && certain) pushurls.add(sub);
			else if (key === "vcs") doubt(false);
		} else if (section === "branch" && (key === "remote" || key === "pushremote")) elsewhere.push({ address: value, pushurl: false, push: key === "pushremote", own });
		// A copy of a repository that is none of git's.
		else if ((section === "svn-remote" || section === "tfs-remote") && key === "url") anyones = true;
	}
	// A branch may push to or pull from an address written where a remote's name belongs.
	for (const other of elsewhere) if (!names.has(other.address) && other.address !== "." && /[:/]/.test(other.address)) spelled.push(other);

	const addresses: { address: string; push: boolean; own: boolean }[] = [];
	for (const { address, pushurl, push, own, name } of spelled) {
		for (const target of rewritten(address, insteadOf, true)) {
			addresses.push({ address: target, push: pushurl || push, own });
		}
		// git rewrites where it pushes to only for a remote that has no `pushurl`.
		if (pushurl || (name !== undefined && pushurls.has(name))) continue;
		for (const target of rewritten(address, pushInsteadOf, false)) addresses.push({ address: target, push: true, own });
	}
	// The pre-config way to define a remote.
	if (hasLegacy(remotesDir) || hasLegacy(branchesDir)) doubt(false);
	const follow = async (target: Repository | undefined, push: boolean) => {
		if (!target) return doubt(push);
		if (visited.has(target.commonDir)) return;
		visited.add(target.commonDir);
		const theirs = await remotesOf(target, visited, undefined, deps);
		// A repository that names nobody does not say what this one belongs to.
		if (theirs.unclear || theirs.addresses === 0) doubt(push, !theirs.anyones);
		for (const [name, pushOnly] of theirs.repos) found(name, push || pushOnly);
	};
	// What is fetched from first, so that a repository met twice is not taken for a mere push address.
	addresses.sort((a, b) => Number(a.push) - Number(b.push));
	let named = false;
	for (const { address, push, own } of addresses) {
		const repo = repoOf(address);
		if (repo !== undefined) {
			named ||= own;
			found(repo, push);
			continue;
		}
		const local = localPath(address, root);
		if (local !== undefined && deps) deps.add(local);
		await follow(local === undefined ? undefined : await repositoryAt(local), push);
	}
	for (const borrowed of alternates) {
		if (borrowed === null) doubt(false);
		else {
			deps?.add(borrowed);
			// Nothing can be read from a directory that is not there.
			if (statOfSync(borrowed)) await follow(await repositoryAt(path.dirname(realishSync(borrowed))), false);
		}
	}
	return { repos, addresses: addresses.length, named, unclear, anyones };
}

async function checkoutAt(root: string, gitDir: string): Promise<Checkout> {
	const cacheKey = `${root}\0${gitDir}`;
	const envKey = gitEnvKey();
	const canCache = !process.env.GIT_CONFIG_COUNT;
	if (canCache) {
		const cached = checkoutCache.get(cacheKey);
		if (cached && cached.envKey === envKey) {
			let same = true;
			for (let i = 0; i < cached.stamps.length; i++) {
				if (fileStampSync(cached.stamps[i][0]) !== cached.stamps[i][1]) {
					same = false;
					break;
				}
			}
			if (same) return cached.checkout;
		}
	}
	const headFile = path.join(gitDir, "HEAD");
	const commonFile = path.join(gitDir, "commondir");
	const [commonDir, head] = await Promise.all([commonDirOf(gitDir), textOf(headFile)]);
	if (typeof head !== "string") return { root, gitDir, commonDir, repos: [], pushRepos: [], unclear: "config", anyones: true };
	const deps = canCache ? new Set<string>([headFile, commonFile]) : undefined;
	const remotes = await remotesOf({ root, gitDir, commonDir }, new Set([commonDir]), head, deps);
	const { repos, anyones } = remotes;
	// A directory on this machine, or a remote from the person's own settings, adds to what a checkout is but is never all of it: a
	// private repository that pulls from a project's clone would otherwise pass for the project.
	const unclear = !remotes.named && repos.size > 0 ? "config" : remotes.unclear;
	const pushRepos = [...repos].filter(([, pushOnly]) => pushOnly).map(([repo]) => repo);
	const branch = /^ref: refs\/heads\/(.+)$/.exec(head.trim())?.[1];
	const checkout: Checkout = { root, gitDir, commonDir, repos: [...repos.keys()], pushRepos, unclear, anyones, ...(branch !== undefined && isBranch(branch) ? { branch } : {}) };
	if (deps && deps.size > 0 && !checkout.unclear) {
		const files = [...deps];
		if (checkoutCache.size >= CHECKOUT_CACHE_MAX) checkoutCache.clear();
		checkoutCache.set(cacheKey, { envKey, stamps: files.map(file => [file, fileStampSync(file)]), checkout });
	}
	return checkout;
}

/** Whether a directory with these entries is itself a repository, as a bare one is. */
export function looksBare(names: readonly string[]): boolean {
	return names.includes("HEAD") && names.includes("objects") && names.includes("refs") && names.includes("config");
}

/** The nearest enclosing checkout of a file or directory, which need not exist. */
export async function checkoutOf(target: string, resolved?: string): Promise<Checkout | undefined> {
	let dir = resolved ?? realishSync(target);
	// If `target` is an existing regular file, jump straight to its parent directory.
	const firstInfo = statOfSync(dir);
	if (firstInfo && !firstInfo.isDirectory()) dir = path.dirname(dir);
	let checkedFirst = firstInfo?.isDirectory() === true;
	for (;;) {
		const isDir = checkedFirst || statOfSync(dir)?.isDirectory() === true;
		checkedFirst = false;
		if (isDir) {
			const dotGit = path.join(dir, ".git");
			const entry = statOfSync(dotGit);
			if (entry?.isDirectory()) {
				if (statOfSync(path.join(dotGit, "HEAD"))) return checkoutAt(dir, realishSync(dotGit));
			} else if (entry?.isFile()) {
				const link = await gitLink(dotGit);
				// An empty one leads to no repository that could be anybody's: tools put it where git is to stop looking further up.
				if (link === undefined) return { root: dir, gitDir: dotGit, commonDir: dotGit, repos: [], pushRepos: [], unclear: "config", anyones: entry.size > 0 };
				return checkoutAt(dir, link);
			} else if (path.basename(dir) !== ".git" && statOfSync(path.join(dir, "HEAD"))) {
				let names: string[] = [];
				try {
					names = readdirSync(dir);
				} catch {}
				if (looksBare(names)) return checkoutAt(dir, dir);
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}
