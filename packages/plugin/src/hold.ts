import { readdirSync } from "node:fs";
import path from "node:path";
import { PUBLIC_HOSTS, ownerOf, parseRepo, repoOf } from "@omp-mesh/protocol";
import { sessionIdOfFile } from "./binding";
import type { PublicRepos } from "./public";
import { type Checkout, checkoutOf, expandHome, homeDir, looksBare, realishSync, statOf, statOfSync } from "./repos";
import type { HoldReason } from "./sessions";
import { inSpans, inertTextSpans, type Span } from "./shell-text";

/** By what it is told whose a repository is. */
export interface Ownership {
	/** Those the relay lists, of owners the person accepted. */
	repos: Record<string, string[]>;
	owners: string[];
	publicRepos: PublicRepos;
	/** A repository can be the person's own (D59) without being shared with any project contact. */
	observeRepo?: (repo: string) => void;
}

export interface HoldScope extends Ownership {
	cwd: string;
	/** What another conversation has of somebody else's, by session id or pid. */
	heldBy: (id: string) => Promise<HoldReason | undefined>;
}

interface Search {
	/** How deep to look for repositories below a directory. */
	depth: number;
	/** Whether that enters `node_modules` too. */
	modules?: boolean;
}

const LISTING: Search = { depth: 2 };
const DEEP: Search = { depth: Number.POSITIVE_INFINITY };
const SHALLOW: Search = { depth: 0 };

/**
 * `git push`, and where it sends what: nothing of that is read. Only words spelled out up to the end of the command or a
 * redirection count; a substitution or an input redirection among them leaves the whole command to be judged as before.
 */
const GIT_PUSH = /(\bgit(?:\s+-[cC]\s+[^\s;&|]+|\s+--?[\w-]+(?:=[^\s;&|]*)?)*\s+push)(?![\w-])([^\n;&|<>`$()]*)(?=$|[\n;&|]|>(?!\())/g;
/** Options of a push that name a command to run. */
const PUSH_RUNS = /\s--(?:rece|ex)/;

/** A command that reads from the address it is given. */
const READERS =
	/(?:^|[\s(])(?:curl|wget|gh|glab|git(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S*)?)*\s+(?:clone|fetch|pull|ls-remote|archive|submodule\s+(?:-\S+\s+)*add|remote\s+(?:update|add\s+(?:\S+\s+)*?(?:-f|--fetch))))(?![\w-])/;
/** A call in a program that does. */
const CALLS = /\b(?:fetch|get|request|urlopen|urlretrieve|axios|got|goto|navigate|open|read|download\w*)\s*\(/i;
/** How far before an address is looked for what reads it. */
const STATEMENT_LIMIT = 2000;

const WALK_LIMIT = 20_000;
const SCAN_LIMIT = 1000;
/** What stands where an owner does in the address of a page that is no repository's. */
const NOT_OWNERS = new Set(
	"about advisories api apps codespaces collections contact customer-stories dashboard enterprise explore features help issues join login logout marketplace new notifications organizations orgs pricing projects pulls readme resources rest search security sessions settings signup site solutions sponsors stars team topics trending users".split(" "),
);
/** Tools that read no repository, whatever their text names. */
const SILENT_TOOLS: Record<string, true> = { task: true, todo: true, ask: true, yield: true, wait: true, think: true, web_search: true, retain: true, recall: true, reflect: true, memory_edit: true, learn: true, checkpoint: true, rewind: true, context_notes: true, new_context: true };
const PATH_KEYS: Record<string, true> = { path: true, paths: true, file: true, files: true, file_path: true, cwd: true, program: true, dir: true, directory: true, root: true };

const SELECTOR = /:(?:raw|conflicts|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)$/i;
const RANGE_LIST_TAIL = /^-?\d+(?:[-+]\d*)?$/;

/**
 * Whether a repository is somebody else's: of an owner the person did not accept, and not public. On a server of its own only
 * what the relay lists is the person's: what looks like an owner there can stand for everybody, as in
 * `git.example.org/scm/acme/web`.
 */
async function isForeign(repo: string, { repos, owners, publicRepos }: Ownership): Promise<boolean | undefined> {
	if (PUBLIC_HOSTS[repo.split("/", 1)[0]] === true && owners.includes(ownerOf(repo))) return false;
	if (Object.keys(repos).some(name => (parseRepo(name) ?? name) === repo)) return false;
	const open = await publicRepos.verdict(repo);
	return open === undefined ? undefined : !open;
}

/** What the conversation did, for its person. */
export function holdText({ kind, what }: HoldReason): string {
	if (kind === "repository") return `read something of ${what}, which is somebody else's and not public`;
	return kind === "transcript" ? `read conversation ${what}, which belongs to another relay` : `may have read something of somebody else's (${what})`;
}

/**
 * The first of these repositories that is somebody else's; what is no repository's name stands for one that cannot be told.
 * One whose host could not be asked whether it is public is a reason only when that has to be `certain`.
 */
export async function repoReason(repos: readonly string[], scope: Ownership, certain = false): Promise<HoldReason | undefined> {
	let doubt: HoldReason | undefined;
	for (const repo of repos) {
		scope.observeRepo?.(repo);
		const foreign = await isForeign(repo, scope);
		if (foreign) return { kind: parseRepo(repo) === undefined ? "unknown" : "repository", what: repo };
		if (foreign === undefined) doubt ??= { kind: "unknown", what: repo };
	}
	return certain ? doubt : undefined;
}

/** A checkout is somebody else's when one of its remotes is, also one it only pushes to. Without any it is the person's own. */
async function checkoutReason(checkout: Checkout, scope: HoldScope): Promise<HoldReason | undefined> {
	return (await repoReason(checkout.repos, scope)) ?? (checkout.anyones ? { kind: "unknown", what: checkout.root } : undefined);
}

/** What the conversation has whose transcript this is, or lies in the artifacts directory named after one. */
async function transcriptReason(file: string, scope: HoldScope): Promise<HoldReason | undefined> {
	for (let at = file; at !== path.dirname(at); at = path.dirname(at)) {
		const candidate = at.endsWith(".jsonl") ? at : `${at}.jsonl`;
		if (!statOfSync(candidate)?.isFile()) continue;
		const id = sessionIdOfFile(candidate);
		// A subagent's lies in the directory of its conversation, which is the one that is known.
		const reason = id === undefined ? undefined : await scope.heldBy(id);
		if (reason) return reason;
	}
	return undefined;
}

async function pathReason(absolute: string, scope: HoldScope, search: Search): Promise<HoldReason | undefined> {
	const file = realishSync(absolute);
	const info = search.depth === 0 ? undefined : statOfSync(file);
	const [transcript, checkout] = await Promise.all([transcriptReason(file, scope), checkoutOf(file, file)]);
	const reason = transcript ?? (checkout && (await checkoutReason(checkout, scope)));
	if (reason || search.depth === 0 || !info?.isDirectory()) return reason;
	return below(file, scope, search);
}

/** Directories scanned per event-loop slice so `below` saturates kernel VFS speed without blocking heartbeats/UI. */
const BELOW_SLICE = 64;

/** Repositories somewhere under a directory that is searched, the nearest first; what lies past the limit is not looked at. */
async function below(base: string, scope: HoldScope, search: Search): Promise<HoldReason | undefined> {
	const queue = [{ dir: base, depth: 0 }];
	for (let at = 0; at < queue.length && at < WALK_LIMIT; ) {
		const sliceEnd = Math.min(queue.length, WALK_LIMIT, at + BELOW_SLICE);
		for (; at < sliceEnd; at++) {
			const { dir, depth } = queue[at];
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			if (dir !== base) {
				let hasGit = false;
				let bareFlags = 0;
				for (let j = 0; j < entries.length; j++) {
					const n = entries[j].name;
					if (n === ".git") {
						hasGit = true;
						break;
					}
					if (n === "HEAD") bareFlags |= 1;
					else if (n === "objects") bareFlags |= 2;
					else if (n === "refs") bareFlags |= 4;
					else if (n === "config") bareFlags |= 8;
				}
				if (hasGit || bareFlags === 15) {
					const checkout = await checkoutOf(dir, dir);
					const reason = checkout && (await checkoutReason(checkout, scope));
					if (reason) return reason;
				}
			}
			if (depth >= search.depth) continue;
			for (let j = 0; j < entries.length; j++) {
				const entry = entries[j];
				if (!entry.isDirectory() || entry.name === ".git" || (!search.modules && entry.name === "node_modules")) continue;
				queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
			}
		}
		if (at < queue.length && at < WALK_LIMIT) await new Promise<void>(resolve => setImmediate(resolve));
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
	if (await exists(text)) return [text.trim()].filter(Boolean);
	const entries: string[] = [];
	for (const piece of text.split(";")) {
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
	} else if (PUBLIC_HOSTS[host] !== true && !scope.owners.some(owner => owner.startsWith(`${host}/`))) return undefined;
	const marker = parts.indexOf("-");
	if (marker > 0) parts = parts.slice(0, marker);
	else if (host !== "gitlab.com") parts = parts.slice(0, 2);
	if (parts.length < 2 || NOT_OWNERS.has(parts[0].toLowerCase())) return undefined;
	return parseRepo(`${host}/${parts.join("/").replace(/\.git$/i, "")}`);
}

/** `pr://`, `issue://` and `mr://`: the repository they name, or the one of the working directory. */
async function forgeReason(scheme: string, rest: string, scope: HoldScope): Promise<HoldReason | undefined> {
	const parts = rest.split(/[?#]/, 1)[0].replace(SELECTOR, "").split("/").filter(Boolean);
	if (parts.length === 0 || /^\d+$/.test(parts[0])) return pathReason(scope.cwd, scope, SHALLOW);
	let host = scheme === "mr" ? "gitlab.com" : "github.com";
	if (parts[0].includes(".") || (scheme !== "mr" && parts.length >= 4 && /^\d+$/.test(parts[3]))) host = parts.shift() ?? host;
	const number = parts.findIndex(part => /^\d+$/.test(part));
	const names = scheme === "mr" ? parts.slice(0, number < 0 ? parts.length : number) : parts.slice(0, 2);
	const repo = parseRepo(`${host.toLowerCase()}/${names.join("/")}`);
	return repo === undefined ? undefined : repoReason([repo], scope);
}

/** Any address that names no repository and no conversation reads nothing of somebody else's. */
async function urlReason(url: string, scope: HoldScope, writing = false): Promise<HoldReason | undefined> {
	const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(url);
	if (!match) return undefined;
	const scheme = match[1].toLowerCase();
	const host = match[2].split(/[/?#]/, 1)[0].replace(SELECTOR, "");
	if (scheme === "http" || scheme === "https") {
		const repo = webRepo(url, scope);
		return repo === undefined ? undefined : repoReason([repo], scope);
	}
	if (scheme === "pr" || scheme === "issue" || scheme === "mr") return forgeReason(scheme, match[2], scope);
	// Writing to these is sending, which reads nothing. A name that is no number is a subagent of this process, or a teammate.
	if (!writing && (scheme === "session" || ((scheme === "agent" || scheme === "history") && /^\d+$/.test(host)))) return scope.heldBy(host);
	// These show the history and uncommitted changes of the working directory's repository.
	if (scheme === "git" || scheme === "conflict") return pathReason(scope.cwd, scope, SHALLOW);
	return undefined;
}

/** A repository a forge command line names, as `owner/repo`, `host/owner/repo` or an address. */
function cliRepo(name: string, host: string): string | undefined {
	if (name.includes("://") || /^[^/]+:/.test(name)) return repoOf(name);
	const parts = name.replace(/\.git$/i, "").split("/");
	if (parts.length === 2) return parseRepo(`${host}/${parts.join("/")}`);
	return parts.length > 2 && parts[0].includes(".") ? parseRepo(parts.join("/")) : undefined;
}

/** The quote that is still open at the end of `text`. */
function openQuote(text: string): { sign: string; at: number } | undefined {
	let open: { sign: string; at: number } | undefined;
	for (const { 0: sign, index } of text.matchAll(/\\[^]|["'`]/g)) {
		if (sign.length > 1) continue;
		if (open === undefined) open = { sign, at: index };
		else if (open.sign === sign) open = undefined;
	}
	return open;
}

/** Whether the quote `sign` after `before` begins a command or a program that is run, not a text. */
function runs(before: string, sign: string): boolean {
	const bare = before.replace(/"[^"]*"|'[^']*'/g, "_");
	// `bash -lc "…"`, `su bob -c "…"`, `sh <<< "…"`, `pwsh -Command '…'`
	if (/(?:^|[\s(/])(?:(?:ba|da|fi|k|z|pw)?sh|su|script|flock)\s/.test(bare) && /\s(?:-\w*c|-[cC]ommand|<<<)\s*\$?$/.test(bare)) return true;
	if (/(?:^|[\s(])(?:ssh\s+\S|watch\s|tmux\s|parallel\s|eval\s+\$?$)/.test(bare)) return true;
	if (/(?:^|[\s(])(?:rg\s[^\n;|&]*--pre|git\s[^\n;|&]*\bcore\.sshCommand)=$/.test(bare)) return true;
	// `["bash", "-c", "…"]`, `os.system("…")`, `sh(f"…")`, a program's `` $`…` ``, and a shell's `` x=`…` ``
	if (/["'/](?:ba|da|fi|k|z)?sh["'],\s*\[?["']-\w*c["'],\s*$/.test(before)) return true;
	if (/\b(?:system|popen|exec(?:Sync)?|spawn(?:Sync)?|run|call|check_call|check_output|get(?:status)?output|sh)\s*\(\s*[a-zA-Z]{0,2}(?:""|'')?$/.test(before)) return true;
	return sign === "`" && /(?:\bsh|\$|\w=)$/.test(before);
}

/** Whether something in `command` reads from an address that follows it. */
const hasReader = (command: string): boolean => READERS.test(command.replace(/["'`,[\]]/g, " ")) || CALLS.test(command);

/** The same for a command that is itself given to something in quotes that runs it, or stands in a substitution. */
function readsWithin(text: string): boolean {
	const from = text.lastIndexOf("$(");
	// In '…' a shell substitutes nothing, and one that is closed has nothing to do with what follows.
	if (from >= 0 && text[from - 1] !== "\\" && !text.includes(")", from) && openQuote(text.slice(0, from))?.sign !== "'" && readsWithin(text.slice(from + 2))) return true;
	const quote = openQuote(text);
	const inside = quote ? text.slice(quote.at + 1) : "";
	if (!quote || inside.trim() === "") return hasReader(text);
	return runs(text.slice(0, quote.at), quote.sign) && readsWithin(inside);
}

/** Whether the command or the call that stands before `at` reads from the address there, instead of only naming it. */
function isRead(text: string, at: number): boolean {
	const statement = text.slice(Math.max(0, at - STATEMENT_LIMIT), at).split(/[\n;|&]/).at(-1) ?? "";
	// In the middle of a longer quoted text it is only mentioned, unless something runs that text.
	const quotes = statement.split(/["'`]/);
	const mentioned = quotes.length % 2 === 0 && quotes.at(-1)?.trim() !== "";
	return (!mentioned && hasReader(statement)) || readsWithin(statement);
}

/** What a command or a program's source would read, as far as its text says. It only ever adds holds. */
async function textReason(source: string, scope: HoldScope, shell = false): Promise<HoldReason | undefined> {
	const spelled = source.replace(/\\\n/g, " ").replace(/\$\{?HOME\}?(?=\/|\b)/g, homeDir()).replace(/\$\{?PWD\}?(?=\/|\b)/g, scope.cwd);
	// An odd number of quotes means that the push stands inside a string, which must stay whole.
	const text = spelled.replace(GIT_PUSH, (all, push: string, operands: string) => (PUSH_RUNS.test(operands) || operands.split(/["']/).length % 2 === 0 ? all : push));
	let inert: Span[] | undefined;
	const reads = (at: number): boolean => {
		if (shell) {
			inert ??= inertTextSpans(text);
			if (inSpans(inert, at)) return false;
		}
		return isRead(text, at);
	};

	// All that a tool is given is what it reads.
	const alone = /^\s*\S+\s*$/.test(text);
	// A scheme is short: without a limit a long run of letters would be gone through anew from each of them.
	for (const match of text.matchAll(/(>\s*["']?)?\b([a-z][a-z0-9+.-]{0,30}):\/\/[^\s'"`<>|;&)\]]*/gi)) {
		const url = match[0].slice(match[1]?.length ?? 0).replace(/[.,:]+$/, "");
		const scheme = match[2].toLowerCase();
		if (scheme === "file") {
			const reason = await pathReason(resolveFrom(scope.cwd, url), scope, SHALLOW);
			if (reason) return reason;
			continue;
		}
		// `ssh://git@host/owner/repo` is a git address, not omp's remote files.
		const remote = scheme === "git" || scheme === "ssh" || scheme === "git+ssh" ? repoOf(url) : undefined;
		const forge = remote !== undefined && (PUBLIC_HOSTS[remote.split("/", 1)[0]] === true || /:\/\/git@/.test(url));
		if ((forge || scheme === "http" || scheme === "https") && !alone && !reads(match.index + (match[1]?.length ?? 0))) continue;
		const reason = forge ? await repoReason([remote], scope) : await urlReason(url, scope, match[1] !== undefined);
		if (reason) return reason;
	}

	const named: (string | undefined)[] = [];
	for (const match of text.matchAll(/\bgit@[a-z0-9.-]+:[\w./~-]+/gi)) if (alone || reads(match.index)) named.push(repoOf(match[0]));
	for (const match of text.matchAll(/\b(gh|glab)\b([^\n;&|]*)/g)) {
		const host = match[1] === "gh" ? "github.com" : "gitlab.com";
		// One blank for each sign, so that a place in it is one in the text.
		const args = match[2].replace(/["',[\]]/g, " ");
		for (const pattern of [/(?:\s-R\s*|\s--repo(?:\s+|=))([^\s=]+)/g, /\srepo\s+(?:clone|view|fork)\s+([^-\s]\S*)/g, /\sapi\s[^\n]*?(\/?repos\/[\w.-]+\/[\w.-]+)/g]) {
			for (const found of args.matchAll(pattern)) {
				const at = match.index + match[1].length + found.index + found[0].length - found[1].length;
				if (reads(at)) named.push(cliRepo(found[1].replace(/^\/?repos\/(?=[^/]+\/)/, ""), host));
			}
		}
	}
	for (const match of text.matchAll(/(\bgit\s+clone\b)([^\n;&|]*)/g)) {
		for (const word of match[2].matchAll(/[^"'\s,]+/g)) {
			if (/^[^-/.][^/]*:/.test(word[0]) && reads(match.index + match[1].length + word.index)) named.push(repoOf(word[0]));
		}
	}
	const foreign = await repoReason(named.filter(repo => repo !== undefined), scope);
	if (foreign) return foreign;

	// Blanks only: with line breaks among them, many empty lines would be gone through anew from each.
	const searches = /(?:^|[;&|(\n`]|\$\(|\s-\w*c\s+["']|\beval\s+["'])[^\S\n]*(?:sudo\s+)?(?:rg|ag|find|fd|tree)\b|\bgrep\s+(?:-\S+\s+)*(?:-[a-zA-Z]*[rR]|--recursive)/.test(text);
	const bases = [scope.cwd];
	for (const match of text.matchAll(/(?:\bcd|\bpushd|\s-C|--git-dir(?:=|\s)|--work-tree(?:=|\s)|\bchdir\()\s*["']?([^\s'"`;|&)]+)/g)) {
		const target = resolveFrom(scope.cwd, match[1]);
		if ((await statOf(target))?.isDirectory()) bases.push(target);
	}
	// A command may read where it runs without naming anything there. When it moves elsewhere, that is where it searches.
	for (const [at, base] of bases.entries()) {
		const reason = await pathReason(base, scope, searches && (at > 0 || bases.length === 1) ? DEEP : SHALLOW);
		if (reason) return reason;
	}

	const words = new Set<string>();
	for (const match of text.matchAll(/"([^"\n]{1,400})"|'([^'\n]{1,400})'/g)) words.add(match[1] ?? match[2]);
	for (const word of text.replace(/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s'"`<>|;&)\]]*/gi, " ").split(/[\s'"`;|&()<>=,[\]]+/)) words.add(word);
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
			if (++checked > SCAN_LIMIT) return undefined;
			const reason = await pathReason(target, scope, searches ? DEEP : SHALLOW);
			if (reason) return reason;
			if (outside) break;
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

/** What a tool call reads that is somebody else's; the first of it. */
export async function readReason(toolName: string, input: Record<string, unknown>, scope: HoldScope): Promise<HoldReason | undefined> {
	if (readsNothing(toolName)) return undefined;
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
			return firstReason(paths.length > 0 ? paths : ["."], scope, { ...DEEP, modules: input.gitignore === false });
		case "write":
			return firstReason(paths, scope, LISTING, true);
		case "edit":
			return firstReason(editTargets(input), scope, LISTING);
		case "bash":
			return typeof input.command === "string" ? textReason(input.command, scope, true) : undefined;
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
				return repo === undefined ? undefined : repoReason([repo], scope);
			}
			return pathReason(scope.cwd, scope, SHALLOW);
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
	const command = /^\s*(!{1,2}|\${1,2}(?=\s))([\s\S]*)$/.exec(text);
	if (command !== null) {
		const reason = await textReason(command[2], scope, command[1].startsWith("!"));
		if (reason) return reason;
	}
	for (const match of text.matchAll(/(?<![^\s([{<"'`])@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g)) {
		const mention = match[1] ?? match[2] ?? match[3].replace(/^[`"'([{<]+|[)\]}>.,;:!?"'`]+$/g, "");
		if (mention === "") continue;
		const url = asUrl(mention);
		let reason: HoldReason | undefined;
		if (url !== undefined && /:\/\//.test(mention)) reason = await urlReason(url, scope);
		else {
			const resolved = await namedPath(mention, scope.cwd);
			if (await statOf(resolved)) reason = await pathReason(resolved, scope, LISTING);
		}
		if (reason) return reason;
	}
	return undefined;
}
