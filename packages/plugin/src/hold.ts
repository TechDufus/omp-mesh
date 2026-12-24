import { readdir } from "node:fs/promises";
import path from "node:path";
import { PUBLIC_HOSTS, parseRepo, repoOf } from "@omp-mesh/protocol";
import { sessionIdOfFile } from "./binding";
import type { PublicRepos } from "./public";
import { type Checkout, checkoutOf, expandHome, hasUnpublished, homeDir, isInside, isPublishedFile, looksBare, realish, statOf, unpublishedUnder } from "./repos";
import type { HoldReason } from "./sessions";

export interface HoldScope {
	cwd: string;
	repos: Record<string, string[]>;
	publicRepos: PublicRepos;
	ownRoots: string[];
	transcriptAllowed: (id: string) => boolean;
	/** omp's memory is off or kept per project, so recalling it reads nothing foreign. */
	memoryIsLocal?: boolean;
	/** omp's data directories; by default those of the environment. */
	agentDirs?: string[];
}

interface Search {
	/** How deep to look for repositories below a directory. */
	depth: number;
	/** Whether file contents are read, so that a public clone must hold nothing unpublished. */
	contents: boolean;
	ignored: boolean;
	/** Whether the walk for nested repositories enters `node_modules` too. */
	modules?: boolean;
	/** Whether commits, stashes and changes are read, so that a public clone must have none of its own. */
	history?: boolean;
}

const LISTING: Search = { depth: 2, contents: false, ignored: false };
const DEEP: Search = { depth: Number.POSITIVE_INFINITY, contents: true, ignored: false };
const SHALLOW: Search = { depth: 0, contents: false, ignored: false };

/** git commands that print file contents or commit messages. */
const GIT_PRINTS =
	/\bgit\b(?:\s+-\S+(?:\s+[^-\s]\S*)?)*?\s+(?:(?:show|diff|log|blame|annotate|grep|cat-file|archive|shortlog|whatchanged|format-patch|range-diff|reflog|rev-list|for-each-ref|notes)\b|stash\s+(?:show|list)\b|(?:branch|tag|status|cherry)\b[^\n;&|]*\s(?:-[a-zA-Z]*[vn]|--verbose))/;
/** `git grep` told to read what git does not track. */
const GIT_GREPS_IGNORED = /\bgit\b[^\n;&|]*\sgrep\b[^\n;&|]*\s--no-(?:index|exclude-standard)\b/;
/**
 * `git push`, and where it sends what: nothing of that is read. Only words spelled out up to the end of the command or a
 * redirection count; a substitution or an input redirection among them leaves the whole command to be judged as before.
 */
const GIT_PUSH = /(\bgit(?:\s+-[cC]\s+[^\s;&|]+|\s+--?[\w-]+(?:=[^\s;&|]*)?)*\s+push)(?![\w-])([^\n;&|<>`$()]*)(?=$|[\n;&|]|>(?!\())/g;
/** Options of a push that name a command to run. */
const PUSH_RUNS = /\s--(?:rece|ex)/;

const WALK_LIMIT = 20_000;
const SCAN_LIMIT = 1000;
/** Directories of omp's agent directory that hold instructions and code, not what conversations read. */
const AGENT_STATIC: Record<string, true> = { skills: true, rules: true, commands: true, prompts: true, themes: true, plugins: true, extensions: true, agents: true, tools: true, hooks: true };
/** Schemes that show only what this conversation or omp itself wrote. */
const HARMLESS: Record<string, true> = { help: true, omp: true, skill: true, rule: true, local: true, artifact: true, proc: true, cfg: true, attachment: true };
/** Schemes worth finding in a command; any other in free text is some program's own address. */
const SCANNED: Record<string, true> = { pr: true, issue: true, mr: true, ssh: true, vault: true, memory: true, mcp: true, session: true, history: true, agent: true, security: true, git: true, conflict: true, file: true, http: true, https: true };
const NOT_OWNERS: Record<string, true> = { about: true, apps: true, collections: true, features: true, marketplace: true, orgs: true, search: true, settings: true, sponsors: true, topics: true, explore: true, help: true };
const MEMORY_TOOLS: Record<string, true> = { recall: true, reflect: true, memory_edit: true };
/** Tools whose text is an instruction or a note, not something that reads. */
const SILENT_TOOLS: Record<string, true> = { task: true, todo: true, ask: true, yield: true, wait: true, think: true, web_search: true, retain: true, learn: true, checkpoint: true, rewind: true, context_notes: true, new_context: true };
const PATH_KEYS: Record<string, true> = { path: true, paths: true, file: true, files: true, file_path: true, cwd: true, program: true, dir: true, directory: true, root: true };

const SELECTOR = /:(?:raw|conflicts|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)$/i;
const RANGE_LIST_TAIL = /^-?\d+(?:[-+]\d*)?$/;

async function repoReason(repo: string, scope: HoldScope, kind: "repository" | "url"): Promise<HoldReason | undefined> {
	if (listed(repo, scope) || (await scope.publicRepos.isPublic(repo))) return undefined;
	return { kind, what: repo };
}

function listed(repo: string, scope: HoldScope): boolean {
	return Object.keys(scope.repos).some(name => (parseRepo(name) ?? name) === repo);
}

/** Judges a checkout by its remotes; `published` asks whether what is read of a merely public clone is published. */
async function checkoutReason(checkout: Checkout, scope: HoldScope, published: () => Promise<string | undefined>): Promise<HoldReason | undefined> {
	if (checkout.unclear === "config" || checkout.repos.length === 0) return { kind: "repository", what: checkout.root };
	let relayHasIt = false;
	let pushedTo: string | undefined;
	for (const repo of checkout.repos) {
		if (listed(repo, scope)) relayHasIt = true;
		else if (!(await scope.publicRepos.isPublic(repo))) {
			if (!checkout.pushRepos.includes(repo)) return { kind: "repository", what: repo };
			pushedTo ??= repo;
		}
	}
	// What is fetched passes; only where it pushes to does not.
	if (pushedTo !== undefined) return { kind: "push", what: pushedTo };
	if (checkout.unclear) return { kind: "push", what: checkout.root };
	if (relayHasIt) return undefined;
	const file = await published();
	return file === undefined ? undefined : { kind: "file", what: file };
}

function agentDirs(scope: HoldScope): string[] {
	if (scope.agentDirs) return scope.agentDirs;
	const home = homeDir();
	const dirs = [path.join(home, ".omp"), path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local/share"), "omp"), path.join(process.env.XDG_STATE_HOME ?? path.join(home, ".local/state"), "omp")];
	if (process.env.PI_CODING_AGENT_DIR) dirs.push(process.env.PI_CODING_AGENT_DIR);
	return dirs;
}

/** omp's own data and other conversations' transcripts; `null` when the path is neither. */
async function ompReason(file: string, scope: HoldScope): Promise<HoldReason | undefined | null> {
	for (const root of scope.ownRoots) if (isInside(file, await realish(root))) return undefined;
	// A session file, or something in the artifacts directory named after one.
	for (let at = file; at !== path.dirname(at); at = path.dirname(at)) {
		const candidate = at.endsWith(".jsonl") ? at : `${at}.jsonl`;
		const id = (await statOf(candidate))?.isFile() ? sessionIdOfFile(candidate) : undefined;
		if (id !== undefined) return scope.transcriptAllowed(id) ? undefined : { kind: "transcript", what: id };
	}
	for (const dir of agentDirs(scope)) {
		const root = await realish(dir);
		if (!isInside(file, root)) continue;
		const parts = path.relative(root, file).split(path.sep);
		if (parts.some(part => AGENT_STATIC[part] === true) || path.basename(file) === "AGENTS.md") return undefined;
		return { kind: parts.some(part => part.startsWith("memor") || part.startsWith("mnemopi")) ? "memory" : "file", what: file };
	}
	return null;
}

async function pathReason(absolute: string, scope: HoldScope, search: Search): Promise<HoldReason | undefined> {
	const file = await realish(absolute);
	const own = await ompReason(file, scope);
	if (own !== null) return own;
	const info = await statOf(file);
	const checkout = await checkoutOf(file);
	if (checkout) {
		const reason = await checkoutReason(checkout, scope, async () => {
			if (info?.isFile()) return (await isPublishedFile(checkout, file)) ? undefined : file;
			if (search.history && (await hasUnpublished(checkout))) return checkout.root;
			return info?.isDirectory() && search.contents ? unpublishedUnder(checkout, file, search.ignored) : undefined;
		});
		if (reason) return reason;
	}
	if (!info?.isDirectory() || search.depth === 0) return undefined;
	return below(file, scope, search);
}

/** Repositories, and omp's data, somewhere under a directory that is searched. */
async function below(base: string, scope: HoldScope, search: Search): Promise<HoldReason | undefined> {
	for (const dir of agentDirs(scope)) {
		const root = await realish(dir);
		if (root !== base && isInside(root, base) && (await statOf(root))) return { kind: "file", what: root };
	}
	const queue = [{ dir: base, depth: 0 }];
	for (let at = 0; at < queue.length; at++) {
		if (at >= WALK_LIMIT) return { kind: "unknown", what: `too many directories under ${base} to check` };
		const { dir, depth } = queue[at];
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
		if (!entries) continue;
		const names = entries.map(entry => entry.name);
		if (dir !== base && (names.includes(".git") || looksBare(names))) {
			const checkout = await checkoutOf(dir);
			const reason = checkout && (await checkoutReason(checkout, scope, async () => (search.contents ? unpublishedUnder(checkout, dir, search.ignored) : undefined)));
			if (reason) return reason;
		}
		if (depth >= search.depth) continue;
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === ".git" || (!search.modules && entry.name === "node_modules")) continue;
			queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
		}
	}
	return undefined;
}

/** `{a,b}` alternatives written out, so that no alternative hides outside the fixed part of a glob. */
function expandBraces(text: string, limit = 64): string[] {
	const match = /\{([^{}]*,[^{}]*)\}/.exec(text);
	if (!match || limit <= 1) return [text];
	const options = match[1].split(",");
	return options.flatMap(option => expandBraces(text.slice(0, match.index) + option + text.slice(match.index + match[0].length), Math.ceil(limit / options.length)));
}

const resolveFrom = (cwd: string, text: string): string => path.resolve(cwd, expandHome(text.startsWith("file://") ? decodeURIComponent(text.slice(7)) : text));

/** The path an entry names, without line selectors, archive members or table names. */
async function namedPath(entry: string, cwd: string): Promise<string> {
	const whole = resolveFrom(cwd, entry);
	if (await statOf(whole)) return whole;
	const bare = entry.startsWith("@") ? entry.slice(1) : entry;
	for (let at = bare.length - 1; at > 0; at--) {
		if (bare[at] !== ":" && bare[at] !== "?") continue;
		const head = resolveFrom(cwd, bare.slice(0, at));
		if ((await statOf(head))?.isFile()) return head;
	}
	let trimmed = bare;
	while (SELECTOR.test(trimmed)) trimmed = trimmed.replace(SELECTOR, "");
	return resolveFrom(cwd, trimmed);
}

/** The entries of a `;`, `,` or space separated list; an existing path is never split. */
async function splitList(text: string, cwd: string): Promise<string[]> {
	const exists = async (part: string) => (await statOf(resolveFrom(cwd, part.replace(SELECTOR, "")))) !== undefined;
	const entries: string[] = [];
	for (const piece of (await exists(text)) ? [text] : text.split(";")) {
		const entry = piece.trim();
		if (entry === "") continue;
		if (await exists(entry)) {
			entries.push(entry);
			continue;
		}
		const parts: string[] = [];
		let braces = 0;
		let start = 0;
		for (let at = 0; at <= entry.length; at++) {
			if (entry[at] === "{") braces++;
			else if (entry[at] === "}") braces--;
			else if (at === entry.length || (braces === 0 && (entry[at] === "," || entry[at] === " "))) {
				const part = entry.slice(start, at).trim();
				start = at + 1;
				if (part === "" || (RANGE_LIST_TAIL.test(part) && parts.length > 0)) continue;
				parts.push(part);
			}
		}
		entries.push(...parts);
	}
	return entries;
}

/** A tool's path argument: one path or a list, possibly globs and URLs. */
async function targetReason(text: string, cwd: string, scope: HoldScope, search: Search, writing = false): Promise<HoldReason | undefined> {
	const trimmed = text.trim();
	if (trimmed === "") return undefined;
	const hashline = /^\[([^\]\n]+?)(?:#[0-9a-f]{4})?\]$/i.exec(trimmed)?.[1];
	const value = hashline ?? trimmed;
	const url = asUrl(value);
	if (url !== undefined && !value.includes(";") && !(await statOf(path.resolve(cwd, value)))) return urlReason(url, scope, writing);
	for (const entry of await splitList(value, cwd)) {
		if (entry.startsWith("!")) continue;
		const part = asUrl(entry);
		if (part !== undefined && !(await statOf(path.resolve(cwd, entry)))) {
			const reason = await urlReason(part, scope, writing);
			if (reason) return reason;
			continue;
		}
		for (const alternative of expandBraces(entry)) {
			let reason: HoldReason | undefined;
			if (/[*?[]/.test(alternative) && !(await statOf(resolveFrom(cwd, alternative.replace(SELECTOR, ""))))) {
				const segments = expandHome(alternative).split("/");
				const fixed = segments.slice(0, segments.findIndex(segment => /[*?[]/.test(segment))).join("/");
				reason = await pathReason(path.resolve(cwd, fixed || (alternative.startsWith("/") ? "/" : ".")), scope, search);
			} else reason = await pathReason(await namedPath(alternative, cwd), scope, search);
			if (reason) return reason;
		}
	}
	return undefined;
}

/** `text` as a URL, or undefined for a path. */
function asUrl(text: string): string | undefined {
	// A directory glued in front of a URL is dropped, as omp drops it.
	const prefixed = /[\\/]((?:local|skill|rule|agent|history|session|artifact|memory|pr|issue|mr|ssh|vault|mcp):\/\/.*)$/i.exec(text);
	if (prefixed && !/^[a-z][a-z0-9+.-]+:/i.test(text)) return prefixed[1];
	if (/^[a-z][a-z0-9+.-]+:\/\//i.test(text)) return text.startsWith("file://") ? undefined : text;
	if (/^www\./i.test(text)) return `https://${text}`;
	const single = /^([a-z][a-z0-9+.-]+):\/?(.*)$/is.exec(text);
	if (!single || single[1].includes(".")) return undefined;
	// `name:12` and `name:raw` are a file with a selector.
	if (/^(?:raw|conflicts|-?\d)/i.test(single[2])) return undefined;
	return `${single[1]}://${single[2]}`;
}

/** The repository a web address of a forge belongs to; undefined when it is not one. */
function webRepo(url: string, scope: HoldScope): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	let host = parsed.hostname.toLowerCase().replace(/^www\./, "");
	let parts = parsed.pathname.split("/").filter(Boolean);
	if (host === "raw.githubusercontent.com" || host === "codeload.github.com") host = "github.com";
	else if (host === "api.github.com" && parts[0] === "repos") {
		host = "github.com";
		parts = parts.slice(1);
	} else if (PUBLIC_HOSTS[host] !== true && !Object.keys(scope.repos).some(repo => repo.startsWith(`${host}/`))) return undefined;
	const marker = parts.indexOf("-");
	if (marker > 0) parts = parts.slice(0, marker);
	else if (host !== "gitlab.com") parts = parts.slice(0, 2);
	if (parts.length < 2 || NOT_OWNERS[parts[0].toLowerCase()] === true) return undefined;
	return parseRepo(`${host}/${parts.join("/").replace(/\.git$/i, "")}`);
}

/** `pr://`, `issue://` and `mr://`: the repository they name, or the one of the working directory. */
async function forgeReason(scheme: string, rest: string, url: string, scope: HoldScope): Promise<HoldReason | undefined> {
	const parts = rest.split(/[?#]/, 1)[0].replace(SELECTOR, "").split("/").filter(Boolean);
	if (parts.length === 0 || /^\d+$/.test(parts[0])) {
		const checkout = await checkoutOf(scope.cwd);
		if (!checkout || checkout.unclear || checkout.repos.length === 0) return { kind: "url", what: url };
		for (const repo of checkout.repos) {
			const reason = await repoReason(repo, scope, "url");
			if (reason) return reason;
		}
		return undefined;
	}
	let host = scheme === "mr" ? "gitlab.com" : "github.com";
	if (parts[0].includes(".") || (scheme !== "mr" && parts.length >= 4 && /^\d+$/.test(parts[3]))) host = parts.shift() ?? host;
	const number = parts.findIndex(part => /^\d+$/.test(part));
	const names = scheme === "mr" ? parts.slice(0, number < 0 ? parts.length : number) : parts.slice(0, 2);
	const repo = parseRepo(`${host.toLowerCase()}/${names.join("/")}`);
	return repo === undefined ? { kind: "url", what: url } : repoReason(repo, scope, "url");
}

async function urlReason(url: string, scope: HoldScope, writing = false): Promise<HoldReason | undefined> {
	const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(url);
	if (!match) return { kind: "url", what: url };
	const scheme = match[1].toLowerCase();
	const host = match[2].split(/[/?#]/, 1)[0].replace(SELECTOR, "");
	if (HARMLESS[scheme] === true) return undefined;
	if (scheme === "http" || scheme === "https") {
		const repo = webRepo(url, scope);
		return repo === undefined ? undefined : repoReason(repo, scope, "url");
	}
	if (scheme === "pr" || scheme === "issue" || scheme === "mr") return forgeReason(scheme, match[2], url, scope);
	// Writing to these is sending, which reads nothing.
	if (writing && (scheme === "agent" || scheme === "history" || scheme === "session")) return undefined;
	if (scheme === "agent" || scheme === "history") {
		// Any other name is a subagent of this process, or a teammate.
		return /^\d+$/.test(host) && !scope.transcriptAllowed(host) ? { kind: "transcript", what: url } : undefined;
	}
	if (scheme === "session") return host === "" || host === "current" || scope.transcriptAllowed(host) ? undefined : { kind: "transcript", what: url };
	// These show the history and uncommitted changes of the working directory's repository.
	if (scheme === "git" || scheme === "conflict") return pathReason(scope.cwd, scope, { ...SHALLOW, history: true });
	return { kind: scheme === "memory" ? "memory" : "url", what: url };
}

/** A repository a forge command line names, as `owner/repo`, `host/owner/repo` or an address. */
function cliRepo(name: string, host: string): string | undefined {
	if (name.includes("://") || /^[^/]+:/.test(name)) return repoOf(name);
	const parts = name.replace(/\.git$/i, "").split("/");
	if (parts.length === 2) return parseRepo(`${host}/${parts.join("/")}`);
	return parts.length > 2 && parts[0].includes(".") ? parseRepo(parts.join("/")) : undefined;
}

/** What a command or a program's source would read, as far as its text says. It only ever adds holds. */
async function textReason(source: string, scope: HoldScope): Promise<HoldReason | undefined> {
	const spelled = source.replace(/\\\n/g, " ").replace(/\$\{?HOME\}?(?=\/|\b)/g, homeDir()).replace(/\$\{?PWD\}?(?=\/|\b)/g, scope.cwd);
	// An odd number of quotes means that the push stands inside a string, which must stay whole.
	const text = spelled.replace(GIT_PUSH, (all, push: string, operands: string) => (PUSH_RUNS.test(operands) || operands.split(/["']/).length % 2 === 0 ? all : push));

	for (const match of text.matchAll(/(>\s*["']?)?\b([a-z][a-z0-9+.-]*):\/\/[^\s'"`<>|;&)\]]*/gi)) {
		const url = match[0].slice(match[1]?.length ?? 0).replace(/[.,:]+$/, "");
		const scheme = match[2].toLowerCase();
		if (SCANNED[scheme] !== true && scheme !== "git+ssh") continue;
		if (scheme === "file") {
			const reason = await pathReason(resolveFrom(scope.cwd, url), scope, SHALLOW);
			if (reason) return reason;
			continue;
		}
		// `ssh://git@host/owner/repo` is a git address, not omp's remote files.
		const remote = scheme === "git" || scheme === "ssh" || scheme === "git+ssh" ? repoOf(url) : undefined;
		const forge = remote !== undefined && (PUBLIC_HOSTS[remote.split("/", 1)[0]] === true || /:\/\/git@/.test(url));
		const reason = forge ? await repoReason(remote, scope, "url") : scheme === "git+ssh" ? undefined : await urlReason(url, scope, match[1] !== undefined);
		if (reason) return reason;
	}

	const named: (string | undefined)[] = [];
	for (const match of text.matchAll(/\bgit@[a-z0-9.-]+:[\w./~-]+/gi)) named.push(repoOf(match[0]));
	for (const match of text.matchAll(/\b(gh|glab)\b([^\n;&|]*)/g)) {
		const host = match[1] === "gh" ? "github.com" : "gitlab.com";
		const args = match[2].replace(/["',[\]]+/g, " ");
		for (const flag of args.matchAll(/(?:\s-R\s*|\s--repo(?:\s+|=))([^\s=]+)/g)) named.push(cliRepo(flag[1], host));
		const repo = /\srepo\s+(?:clone|view|fork)\s+([^-\s]\S*)/.exec(args)?.[1];
		if (repo !== undefined) named.push(cliRepo(repo, host));
		const api = /\sapi\s[^\n]*?\/?repos\/([\w.-]+\/[\w.-]+)/.exec(args)?.[1];
		if (api !== undefined) named.push(cliRepo(api, host));
	}
	for (const match of text.matchAll(/\bgit\s+clone\b([^\n;&|]*)/g)) {
		for (const word of match[1].split(/["'\s,]+/)) if (/^[^-/.][^/]*:/.test(word)) named.push(repoOf(word));
	}
	for (const repo of named) {
		const reason = repo === undefined ? undefined : await repoReason(repo, scope, "repository");
		if (reason) return reason;
	}

	const searches = /(?:^|[;&|(\n`]|\$\()\s*(?:sudo\s+)?(?:rg|ag|find|fd|tree)\b|\bgrep\s+(?:-\S+\s+)*(?:-[a-zA-Z]*[rR]|--recursive)/.test(text);
	// Ignore files mean nothing to grep, or to find handing files on; these switches make the others forget theirs. Only flags
	// that take no value may share a cluster, so that `-trust` is not read as `-u`.
	const everything =
		searches &&
		/\bgrep\s+(?:-\S+\s+)*(?:-[a-zA-Z]*[rR]|--recursive)|\bfind\b[^\n]*(?:-exec|\|\s*xargs)|\b(?:rg|ag|fd)\b[^\n;&|]*\s(?:-[inwsSlcHFoxvL.]*u[inwsSlcHFoxvLu.]*|--unrestricted|--no-ignore[\w-]*)(?![\w-])|\bfd\b[^\n;&|]*\s-[HgisLau0]*I/.test(text);
	const bases = [scope.cwd];
	for (const match of text.matchAll(/(?:\bcd|\bpushd|\s-C|--git-dir(?:=|\s)|--work-tree(?:=|\s)|\bchdir\()\s*["']?([^\s'"`;|&)]+)/g)) {
		const target = resolveFrom(scope.cwd, match[1]);
		if (!(await statOf(target))?.isDirectory()) continue;
		bases.push(target);
		const reason = await pathReason(target, scope, searches ? DEEP : SHALLOW);
		if (reason) return reason;
	}
	// History and other revisions of the repository the command runs in. `["git", "log"]` reads as the command it runs.
	const loose = text.replace(/["']\s*,\s*["']/g, " ");
	const history = GIT_PRINTS.test(loose);
	if (history || (searches && bases.length === 1)) {
		const search = GIT_GREPS_IGNORED.test(loose) ? { ...DEEP, ignored: true, history } : { ...(searches ? DEEP : SHALLOW), history };
		for (const base of bases) {
			const reason = await pathReason(base, scope, search);
			if (reason) return reason;
		}
	}

	const words = new Set<string>();
	for (const match of text.matchAll(/"([^"\n]{1,400})"|'([^'\n]{1,400})'/g)) words.add(match[1] ?? match[2]);
	for (const word of text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>|;&)\]]*/gi, " ").split(/[\s'"`;|&()<>=,[\]]+/)) words.add(word);
	let checked = 0;
	for (const word of words) {
		if (word === "" || word === "/" || word === "//" || word.startsWith("-") || word.length > 400 || word.includes("://")) continue;
		// Outside the working directory by its spelling; anything else only when such a file exists.
		const outside = /^(?:\/|~(?:\/|$)|\.\.(?:\/|$))|\/\.\.(?:\/|$)/.test(word);
		const glob = word.search(/[*?{]/);
		const fixed = glob < 0 ? word : word.slice(0, word.lastIndexOf("/", glob) + 1);
		if (fixed === "" || fixed === "/") continue;
		for (const base of bases) {
			let target = resolveFrom(base, fixed);
			const exists = (await statOf(target)) !== undefined;
			if (!exists) {
				if (SELECTOR.test(fixed) || fixed.includes(":")) target = await namedPath(fixed, base);
				if (!(outside || (await statOf(target)))) continue;
			}
			if (++checked > SCAN_LIMIT) return { kind: "unknown", what: "too many paths in one command to check" };
			const reason = await pathReason(target, scope, searches ? { ...DEEP, ignored: everything } : SHALLOW);
			if (reason) return reason;
			if (outside) break;
		}
	}
	// A search that names no path reads the directory it runs in, ignored files and all.
	if (everything && checked === 0) {
		for (const base of bases) {
			const reason = await pathReason(base, scope, { ...DEEP, ignored: true });
			if (reason) return reason;
		}
	}
	return undefined;
}

/** Files an edit's input names, in any of omp's edit formats. */
export function editTargets(input: Record<string, unknown>): string[] {
	const targets: string[] = [];
	for (const key of ["path", "file_path", "rename"]) if (typeof input[key] === "string") targets.push(input[key]);
	if (Array.isArray(input.edits)) {
		for (const edit of input.edits) {
			if (typeof edit === "object" && edit !== null && "rename" in edit && typeof edit.rename === "string") targets.push(edit.rename);
		}
	}
	if (typeof input.input === "string") {
		const header = /^(?:@@:open |\*\*\* (?:Add File|Update File|Delete File|Move to): |\[(?=[^\]\n]+\]\s*$)|# (?=\S*[./]\S*$))([^\n]*?)(?:(?:#[0-9A-Fa-f]{4})?\])?\s*$/gm;
		for (const match of input.input.matchAll(header)) targets.push(match[1]);
	}
	return targets;
}

async function firstReason(targets: readonly string[], scope: HoldScope, search: Search, writing = false): Promise<HoldReason | undefined> {
	for (const target of targets) {
		const reason = await targetReason(target, scope.cwd, scope, search, writing);
		if (reason) return reason;
	}
	return undefined;
}

const stringsOf = (value: unknown): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value.filter(entry => typeof entry === "string") : []);

/** A tool that reads nothing, whatever it is given. */
export const readsNothing = (toolName: string): boolean => SILENT_TOOLS[toolName] === true;

/** A tool whose answer depends on {@link HoldScope.memoryIsLocal}. */
export const recalls = (toolName: string): boolean => MEMORY_TOOLS[toolName] === true;

export async function readReason(toolName: string, input: Record<string, unknown>, scope: HoldScope): Promise<HoldReason | undefined> {
	if (readsNothing(toolName)) return undefined;
	if (recalls(toolName)) return scope.memoryIsLocal ? undefined : { kind: "memory", what: toolName };
	const paths = [...stringsOf(input.path), ...stringsOf(input.paths)];
	switch (toolName) {
		case "mesh":
			// It names what is to be worked on, and reads none of it.
			return undefined;
		case "read":
			return firstReason(paths, scope, LISTING);
		case "grep":
		case "glob":
		case "find":
		case "ast_grep":
		case "ast_edit":
			return firstReason(paths.length > 0 ? paths : ["."], scope, { depth: DEEP.depth, contents: toolName !== "glob", ignored: input.gitignore === false, modules: input.gitignore === false });
		case "write":
			return firstReason(paths, scope, LISTING, true);
		case "edit":
			return firstReason(editTargets(input), scope, LISTING);
		case "bash":
			return typeof input.command === "string" ? textReason(input.command, scope) : undefined;
		case "eval":
			return typeof input.code === "string" ? textReason(input.code, scope) : undefined;
		case "lsp": {
			const file = typeof input.file === "string" && input.file !== "*" ? input.file : ".";
			const search = file === "." ? DEEP : LISTING;
			const reason = await firstReason([file, ...(input.action === "rename_file" ? stringsOf(input.new_name) : [])], scope, search);
			return reason ?? (typeof input.payload === "string" ? textReason(input.payload, scope) : undefined);
		}
		case "github":
		case "gitlab": {
			const host = toolName === "github" ? "github.com" : "gitlab.com";
			const name = typeof input.repo === "string" ? input.repo : typeof input.project === "string" ? input.project : undefined;
			if (name !== undefined) {
				const repo = cliRepo(name, host);
				return repo === undefined ? { kind: "url", what: name } : repoReason(repo, scope, "url");
			}
			// A search across every repository the account can see.
			if (typeof input.op === "string" && (input.op === "search_repos" || input.op === "search_projects")) return { kind: "url", what: `${toolName} ${input.op}` };
			return forgeReason(toolName === "github" ? "pr" : "mr", "", `${toolName} on the current repository`, scope);
		}
		default: {
			for (const [key, value] of Object.entries(input)) {
				for (const text of stringsOf(value)) {
					const reason = PATH_KEYS[key] === true ? await targetReason(text, scope.cwd, scope, LISTING) : await textReason(text, scope);
					if (reason) return reason;
				}
			}
			return undefined;
		}
	}
}

/** `@file` mentions, `!` and `$` commands in what the person types. */
export async function mentionReason(text: string, scope: HoldScope): Promise<HoldReason | undefined> {
	const command = /^\s*(?:!{1,2}|\${1,2}(?=\s))([\s\S]*)$/.exec(text)?.[1];
	if (command !== undefined) {
		const reason = await textReason(command, scope);
		if (reason) return reason;
	}
	for (const match of text.matchAll(/(?<![^\s([{<"'`])@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g)) {
		const mention = match[1] ?? match[2] ?? match[3].replace(/^[`"'([{<]+|[)\]}>.,;:!?"'`]+$/g, "");
		if (mention === "") continue;
		const url = asUrl(mention);
		let reason: HoldReason | undefined;
		if (url !== undefined && /:\/\//.test(mention)) reason = await urlReason(url, scope);
		else if (await statOf(await namedPath(mention, scope.cwd))) reason = await pathReason(await namedPath(mention, scope.cwd), scope, LISTING);
		if (reason) return reason;
	}
	return undefined;
}
