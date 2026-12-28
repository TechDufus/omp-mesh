/**
 * Finds character spans inside a shell command that are guaranteed non-executing text arguments of a short allowlist of
 * commands (`git commit -m`, `git log --grep`, `rg`/`grep` pattern, `gh pr`/`gh issue` title or body). Anything ambiguous,
 * dynamic, or outside that list fails closed and is omitted.
 */

export interface Span {
	start: number;
	end: number;
}

interface Word {
	/** Unquoted value for command and flag matching; undefined when dynamic or unclosed. */
	value: string | undefined;
	/** Literal, non-executing character spans inside this word. Empty when dynamic or unclosed. */
	parts: Span[];
	/** Start of the word in the command string. */
	start: number;
}

interface Heredoc {
	delim: string;
	quoted: boolean;
	stripTabs: boolean;
	body?: Span;
}

interface SimpleCommand {
	words: Word[];
	heredocs: Heredoc[];
	/** False if tokenization hit an unclosed construct or ambiguity inside this command. */
	clean: boolean;
}

const ENV_ASSIGN = /^[A-Za-z_]\w*=/;

const GIT_GLOBAL_BOOL = new Set([
	"-p",
	"--paginate",
	"-P",
	"--no-pager",
	"--bare",
	"--no-replace-objects",
	"--no-lazy-fetch",
	"--no-optional-locks",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
]);
const GIT_GLOBAL_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]);

const GIT_COMMIT_SHORT_BOOL = new Set("apsnvqeoiz");
const GIT_COMMIT_VALUE = new Set(["-C", "-c", "-F", "-t", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--file", "--template", "--author", "--date", "--cleanup", "--trailer", "--pathspec-from-file"]);

const GH_TEXT_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
	pr: new Set(["create", "edit", "comment", "close", "reopen", "review", "merge"]),
	issue: new Set(["create", "edit", "comment", "close", "reopen"]),
};
const GH_VALUE_FLAGS = new Set([
	"-R",
	"--repo",
	"-B",
	"--base",
	"-H",
	"--head",
	"-a",
	"--assignee",
	"-l",
	"--label",
	"-m",
	"--milestone",
	"-p",
	"--project",
	"-r",
	"--reviewer",
	"-F",
	"--body-file",
	"-T",
	"--template",
	"--add-assignee",
	"--remove-assignee",
	"--add-label",
	"--remove-label",
	"--add-project",
	"--remove-project",
	"--add-reviewer",
	"--remove-reviewer",
	"--match-head-commit",
	"--author-email",
	"--reason",
	"--jq",
	"--json",
	"--recover",
]);

const RG_SHORT_BOOL = new Set("abcFHhiILlNnoPpPqSsuvwxz0.");
const RG_SHORT_VALUE = new Set("ABCEfgjMmrtT");
const RG_LONG_BOOL = new Set([
	"--hidden",
	"--no-ignore",
	"--no-ignore-vcs",
	"--no-ignore-dot",
	"--no-ignore-global",
	"--no-ignore-parent",
	"--no-ignore-files",
	"--fixed-strings",
	"--ignore-case",
	"--case-sensitive",
	"--smart-case",
	"--line-number",
	"--no-line-number",
	"--with-filename",
	"--no-filename",
	"--heading",
	"--no-heading",
	"--vimgrep",
	"--json",
	"--count",
	"--count-matches",
	"--files-with-matches",
	"--files-without-match",
	"--only-matching",
	"--invert-match",
	"--word-regexp",
	"--line-regexp",
	"--multiline",
	"--multiline-dotall",
	"--pcre2",
	"--follow",
	"--no-follow",
	"--glob-case-insensitive",
	"--quiet",
	"--no-messages",
	"--passthru",
	"--text",
	"--binary",
	"--search-zip",
	"--trim",
	"--column",
	"--byte-offset",
	"--null",
	"--null-data",
	"--crlf",
	"--mmap",
	"--no-mmap",
	"--stats",
	"--max-columns-preview",
	"--no-config",
]);
const RG_LONG_VALUE = new Set([
	"--after-context",
	"--before-context",
	"--context",
	"--encoding",
	"--file",
	"--glob",
	"--iglob",
	"--max-count",
	"--max-depth",
	"--max-filesize",
	"--max-columns",
	"--replace",
	"--threads",
	"--type",
	"--type-not",
	"--type-add",
	"--type-clear",
	"--color",
	"--colors",
	"--engine",
	"--sort",
	"--sortr",
	"--path-separator",
	"--field-context-separator",
	"--field-match-separator",
	"--context-separator",
	"--ignore-file",
]);

const GREP_SHORT_BOOL = new Set("abcEFGHhiILlnoPqrRsUuvwZz");
const GREP_SHORT_VALUE = new Set("ABCDdfm");
const GREP_LONG_BOOL = new Set([
	"--extended-regexp",
	"--fixed-strings",
	"--basic-regexp",
	"--perl-regexp",
	"--ignore-case",
	"--no-ignore-case",
	"--invert-match",
	"--word-regexp",
	"--line-regexp",
	"--count",
	"--files-with-matches",
	"--files-without-match",
	"--only-matching",
	"--line-number",
	"--with-filename",
	"--no-filename",
	"--recursive",
	"--dereference-recursive",
	"--quiet",
	"--silent",
	"--no-messages",
	"--text",
	"--byte-offset",
	"--null",
	"--null-data",
	"--color",
	"--colour",
]);
const GREP_LONG_VALUE = new Set([
	"--after-context",
	"--before-context",
	"--context",
	"--devices",
	"--directories",
	"--file",
	"--max-count",
	"--include",
	"--exclude",
	"--exclude-from",
	"--exclude-dir",
	"--label",
	"--binary-files",
]);

/** Whether `at` lies inside one of `spans` (sorted, non-overlapping). */
export function inSpans(spans: readonly Span[], at: number): boolean {
	let low = 0;
	let high = spans.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const span = spans[mid];
		if (at < span.start) high = mid - 1;
		else if (at >= span.end) low = mid + 1;
		else return true;
	}
	return false;
}

/** Clip spans to those at or after `offset` (for `--flag=<value>` and `-m<value>`). */
function clipFrom(parts: readonly Span[], offset: number): Span[] {
	const out: Span[] = [];
	for (const { start, end } of parts) {
		if (end <= offset) continue;
		out.push({ start: Math.max(start, offset), end });
	}
	return out;
}

/**
 * Check whether `text.slice(start)` begins with a safe `"$(cat <<'DELIM'\n...\nDELIM\n)"` (with a quoted delimiter and
 * nothing else executed inside `$(...)`). Returns the heredoc body span and the index right after the closing `"` if so.
 */
function safeCatHeredocWord(text: string, quoteStart: number): { body: Span; end: number } | undefined {
	if (text[quoteStart] !== '"' || text[quoteStart + 1] !== "$" || text[quoteStart + 2] !== "(") return undefined;
	let i = quoteStart + 3;
	while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
	if (!text.startsWith("cat", i)) return undefined;
	i += 3;
	if (i >= text.length || (text[i] !== " " && text[i] !== "\t")) return undefined;
	while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
	if (!text.startsWith("<<", i)) return undefined;
	i += 2;
	const stripTabs = text[i] === "-";
	if (stripTabs) i++;
	while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
	let delim = "";
	if (text[i] === "'") {
		const close = text.indexOf("'", i + 1);
		if (close < 0 || close === i + 1) return undefined;
		delim = text.slice(i + 1, close);
		i = close + 1;
	} else if (text[i] === "\\") {
		const from = i + 1;
		i = from;
		while (i < text.length && !/[\s;&|<>()]/.test(text[i])) i++;
		if (i === from) return undefined;
		delim = text.slice(from, i);
	} else {
		return undefined;
	}
	if (/[\r\n]/.test(delim)) return undefined;
	while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
	if (text[i] !== "\n") return undefined;
	const bodyStart = i + 1;
	let lineStart = bodyStart;
	while (lineStart <= text.length) {
		const nl = text.indexOf("\n", lineStart);
		const lineEnd = nl < 0 ? text.length : nl;
		const rawLine = text.slice(lineStart, lineEnd);
		const line = stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
		if (line === delim) {
			let after = nl < 0 ? text.length : nl + 1;
			while (after < text.length && /[\s]/.test(text[after])) after++;
			if (text[after] !== ")" || text[after + 1] !== '"') return undefined;
			return { body: { start: bodyStart, end: lineStart }, end: after + 2 };
		}
		if (nl < 0) return undefined;
		lineStart = nl + 1;
	}
	return undefined;
}

/**
 * Advance past a `$(...)` starting at `start` (pointing at `$`), tracking nested quotes and `$(...)`.
 * Returns the index right after the matching `)`, or `undefined` to bail out on `case`, backticks, or unclosed syntax.
 */
function skipCommandSub(text: string, start: number): number | undefined {
	let i = start + 2;
	let depth = 1;
	while (i < text.length && depth > 0) {
		const ch = text[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "'") {
			const close = text.indexOf("'", i + 1);
			if (close < 0) return undefined;
			i = close + 1;
			continue;
		}
		if (ch === '"') {
			i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === "\\") i += 2;
				else if (text[i] === "$" && text[i + 1] === "(") {
					const next = skipCommandSub(text, i);
					if (next === undefined) return undefined;
					i = next;
				} else if (text[i] === "`") return undefined;
				else i++;
			}
			if (i >= text.length) return undefined;
			i++;
			continue;
		}
		if (ch === "`") return undefined;
		// `case ... in a)` uses unmatched `)` in patterns; bail out instead of risking desynchronization.
		if (ch === "c" && text.startsWith("case", i) && (i === 0 || /[\s;&|()]/.test(text[i - 1])) && (i + 4 >= text.length || /[\s;&|()]/.test(text[i + 4]))) return undefined;
		if (ch === "(") depth++;
		else if (ch === ")") depth--;
		i++;
	}
	return depth === 0 ? i : undefined;
}

const isWordBreak = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">" || ch === "(" || ch === ")";

/** Parse one shell word starting at `start`. Returns `bail: true` if synchronization cannot be guaranteed. */
function readWord(text: string, start: number): { word: Word; next: number; bail?: boolean } {
	// Fast path for `"$(cat <<'EOF'\n...\nEOF\n)"` when it is the whole word.
	const safeCat = safeCatHeredocWord(text, start);
	if (safeCat && (safeCat.end >= text.length || isWordBreak(text[safeCat.end]))) {
		return { word: { value: undefined, parts: [safeCat.body], start }, next: safeCat.end };
	}

	let i = start;
	let value = "";
	let dynamic = false;
	const parts: Span[] = [];
	const pushSpan = (from: number, to: number) => {
		if (to <= from) return;
		const last = parts.at(-1);
		if (last && last.end === from) last.end = to;
		else parts.push({ start: from, end: to });
	};

	while (i < text.length && !isWordBreak(text[i])) {
		const ch = text[i];
		if (ch === "'") {
			const close = text.indexOf("'", i + 1);
			if (close < 0) return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
			pushSpan(i + 1, close);
			value += text.slice(i + 1, close);
			i = close + 1;
		} else if (ch === "$" && text[i + 1] === "'") {
			const segStart = i + 2;
			i += 2;
			while (i < text.length && text[i] !== "'") {
				if (text[i] === "\\") i += 2;
				else i++;
			}
			if (i >= text.length) return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
			pushSpan(segStart, i);
			value += text.slice(segStart, i);
			i++;
		} else if (ch === '"') {
			const segStart = i + 1;
			i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === "\\") {
					if (i + 1 < text.length) {
						const escaped = text[i + 1];
						value += escaped === '"' || escaped === "\\" || escaped === "$" || escaped === "`" ? escaped : text.slice(i, i + 2);
						i += 2;
					} else i++;
				} else if (text[i] === "$" && text[i + 1] === "(") {
					dynamic = true;
					const next = skipCommandSub(text, i);
					if (next === undefined) return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
					i = next;
				} else if (text[i] === "`") {
					return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
				} else {
					value += text[i];
					i++;
				}
			}
			if (i >= text.length) return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
			if (!dynamic) pushSpan(segStart, i);
			i++;
		} else if (ch === "$" && text[i + 1] === "(") {
			dynamic = true;
			const next = skipCommandSub(text, i);
			if (next === undefined) return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
			i = next;
		} else if (ch === "`") {
			return { word: { value: undefined, parts: [], start }, next: text.length, bail: true };
		} else if (ch === "\\") {
			if (i + 1 < text.length) {
				pushSpan(i, i + 2);
				value += text[i + 1];
				i += 2;
			} else i++;
		} else {
			const litStart = i;
			while (i < text.length && !isWordBreak(text[i]) && text[i] !== "'" && text[i] !== '"' && text[i] !== "\\" && text[i] !== "`" && !(text[i] === "$" && (text[i + 1] === "(" || text[i + 1] === "'"))) {
				i++;
			}
			pushSpan(litStart, i);
			value += text.slice(litStart, i);
		}
	}

	return { word: { value: dynamic ? undefined : value, parts: dynamic ? [] : parts, start }, next: i };
}

/** Parse a heredoc delimiter word right after `<<` or `<<-`. */
function readHeredocDelim(text: string, start: number): { delim: string; quoted: boolean; next: number } | undefined {
	let i = start;
	while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
	if (i >= text.length || isWordBreak(text[i])) return undefined;
	let delim = "";
	let quoted = false;
	while (i < text.length && !isWordBreak(text[i])) {
		const ch = text[i];
		if (ch === "'") {
			const close = text.indexOf("'", i + 1);
			if (close < 0) return undefined;
			quoted = true;
			delim += text.slice(i + 1, close);
			i = close + 1;
		} else if (ch === '"') {
			quoted = true;
			i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === "\\" && i + 1 < text.length) {
					delim += text[i + 1];
					i += 2;
				} else {
					delim += text[i];
					i++;
				}
			}
			if (i >= text.length) return undefined;
			i++;
		} else if (ch === "\\") {
			quoted = true;
			if (i + 1 < text.length) {
				delim += text[i + 1];
				i += 2;
			} else i++;
		} else {
			delim += ch;
			i++;
		}
	}
	return delim === "" ? undefined : { delim, quoted, next: i };
}

/** Consume queued heredoc bodies starting right after a newline. Returns the index after the last delimiter line. */
function consumeHeredocs(text: string, start: number, pending: Heredoc[]): number | undefined {
	let i = start;
	for (const doc of pending) {
		const bodyStart = i;
		let found = false;
		while (i <= text.length) {
			const nl = text.indexOf("\n", i);
			const lineEnd = nl < 0 ? text.length : nl;
			const rawLine = text.slice(i, lineEnd);
			const line = doc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
			if (line === doc.delim) {
				if (doc.quoted) doc.body = { start: bodyStart, end: i };
				i = nl < 0 ? text.length : nl + 1;
				found = true;
				break;
			}
			if (nl < 0) break;
			i = nl + 1;
		}
		if (!found) return undefined;
	}
	return i;
}

/** Tokenize a shell command string into simple commands; stops early on any construct that could desynchronize parsing. */
function parseCommands(text: string): SimpleCommand[] {
	const commands: SimpleCommand[] = [];
	let current: SimpleCommand = { words: [], heredocs: [], clean: true };
	let pendingHeredocs: Heredoc[] = [];
	const flush = () => {
		if (current.words.length > 0) commands.push(current);
		current = { words: [], heredocs: [], clean: true };
	};

	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "\n") {
			flush();
			i++;
			if (pendingHeredocs.length > 0) {
				const next = consumeHeredocs(text, i, pendingHeredocs);
				pendingHeredocs = [];
				if (next === undefined) return commands;
				i = next;
			}
			continue;
		}
		if (ch === "#") {
			const nl = text.indexOf("\n", i);
			if (nl < 0) break;
			i = nl;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|") {
			if (ch === "&" && text[i + 1] === ">") {
				// `&>` or `&>>` redirection, not a command separator.
				i += text[i + 2] === ">" ? 3 : 2;
				while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
				if (i < text.length && !isWordBreak(text[i])) {
					const target = readWord(text, i);
					if (target.bail) return commands;
					i = target.next;
				}
				continue;
			}
			flush();
			if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && (text[i + 1] === "|" || text[i + 1] === "&"))) i += 2;
			else i++;
			continue;
		}
		if (ch === "(" || ch === ")") {
			flush();
			i++;
			continue;
		}
		// Optional file-descriptor prefix on a redirection, e.g. `2>&1`, `0<<'EOF'`.
		let redirAt = i;
		if (ch >= "0" && ch <= "9") {
			let d = i;
			while (d < text.length && text[d] >= "0" && text[d] <= "9") d++;
			if (d < text.length && (text[d] === "<" || text[d] === ">")) redirAt = d;
		}
		if (text[redirAt] === "<" || text[redirAt] === ">") {
			const fd = redirAt > i ? text.slice(i, redirAt) : "";
			const op = text[redirAt];
			// Process substitution `<(...)` or `>(...)`: bail out for this command.
			if (text[redirAt + 1] === "(") {
				current.clean = false;
				const next = skipCommandSub(text, redirAt);
				if (next === undefined) return commands;
				i = next;
				continue;
			}
			if (op === "<" && text[redirAt + 1] === "<" && text[redirAt + 2] !== "<") {
				const stripTabs = text[redirAt + 2] === "-";
				const parsed = readHeredocDelim(text, redirAt + (stripTabs ? 3 : 2));
				if (!parsed) return commands;
				const doc: Heredoc = { delim: parsed.delim, quoted: parsed.quoted, stripTabs };
				pendingHeredocs.push(doc);
				if (fd === "" || fd === "0") current.heredocs.push(doc);
				i = parsed.next;
				continue;
			}
			// Skip operator (`<<<`, `>>`, `<>`, `>&`, `<&`, `>|`, `<`, `>`) and its target word.
			if (op === "<" && text[redirAt + 1] === "<" && text[redirAt + 2] === "<") i = redirAt + 3;
			else if (text[redirAt + 1] === op || text[redirAt + 1] === "&" || text[redirAt + 1] === ">" || text[redirAt + 1] === "|") i = redirAt + 2;
			else i = redirAt + 1;
			while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
			if (i < text.length && !isWordBreak(text[i])) {
				const target = readWord(text, i);
				if (target.bail) return commands;
				i = target.next;
			}
			continue;
		}

		const { word, next, bail } = readWord(text, i);
		if (bail) {
			current.clean = false;
			return commands;
		}
		current.words.push(word);
		i = next;
	}
	flush();
	return commands;
}

/** Collect inert spans from `git commit` or `git log`. */
function gitSpans(text: string, words: readonly Word[], heredocs: readonly Heredoc[], startAt: number): Span[] {
	let i = startAt;
	while (i < words.length) {
		const v = words[i].value;
		if (v === undefined) return [];
		if (!v.startsWith("-") || v === "-") break;
		if (v.includes("=")) {
			const name = v.slice(0, v.indexOf("="));
			if (!GIT_GLOBAL_VALUE.has(name) && !GIT_GLOBAL_BOOL.has(name)) return [];
			i++;
		} else if (GIT_GLOBAL_BOOL.has(v)) {
			i++;
		} else if (GIT_GLOBAL_VALUE.has(v)) {
			i += 2;
		} else {
			return [];
		}
	}
	const sub = words[i]?.value;
	if (sub === "commit") return gitCommitSpans(text, words, heredocs, i + 1);
	if (sub === "log") return gitLogSpans(text, words, i + 1);
	return [];
}

function gitCommitSpans(text: string, words: readonly Word[], heredocs: readonly Heredoc[], startAt: number): Span[] {
	const out: Span[] = [];
	let readsStdin = false;
	for (let i = startAt; i < words.length; i++) {
		const word = words[i];
		const v = word.value;
		if (v === undefined) continue;
		if (v === "--") break;
		if (v === "-m" || v === "--message") {
			if (i + 1 < words.length) out.push(...words[++i].parts);
		} else if (v.startsWith("--message=") && text.startsWith("--message=", word.start)) {
			out.push(...clipFrom(word.parts, word.start + "--message=".length));
		} else if (v === "-F" || v === "--file") {
			if (i + 1 < words.length && words[++i].value === "-") readsStdin = true;
		} else if (v === "-F-" || v === "--file=-") {
			readsStdin = true;
		} else if (GIT_COMMIT_VALUE.has(v)) {
			i++;
		} else if (v.startsWith("-") && !v.startsWith("--") && v.length > 1) {
			// Short flag bundle like `-am <msg>` or `-m<msg>`.
			let k = 1;
			while (k < v.length && GIT_COMMIT_SHORT_BOOL.has(v[k])) k++;
			if (k < v.length && v[k] === "m") {
				if (k === v.length - 1) {
					if (i + 1 < words.length) out.push(...words[++i].parts);
				} else if (text.startsWith(v.slice(0, k + 1), word.start)) {
					out.push(...clipFrom(word.parts, word.start + k + 1));
				}
			}
		}
	}
	if (readsStdin) for (const doc of heredocs) if (doc.body) out.push(doc.body);
	return out;
}

function gitLogSpans(text: string, words: readonly Word[], startAt: number): Span[] {
	const out: Span[] = [];
	for (let i = startAt; i < words.length; i++) {
		const word = words[i];
		const v = word.value;
		if (v === undefined) continue;
		if (v === "--") break;
		if (v === "--grep") {
			if (i + 1 < words.length) out.push(...words[++i].parts);
		} else if (v.startsWith("--grep=") && text.startsWith("--grep=", word.start)) {
			out.push(...clipFrom(word.parts, word.start + "--grep=".length));
		}
	}
	return out;
}

function ghSpans(text: string, words: readonly Word[], heredocs: readonly Heredoc[], startAt: number): Span[] {
	const group = words[startAt]?.value;
	const action = words[startAt + 1]?.value;
	if (!group || !action || !GH_TEXT_SUBCOMMANDS[group]?.has(action)) return [];
	const out: Span[] = [];
	let readsStdin = false;
	for (let i = startAt + 2; i < words.length; i++) {
		const word = words[i];
		const v = word.value;
		if (v === undefined) continue;
		if (v === "--") break;
		if (v === "--title" || v === "-t" || v === "--body" || v === "-b") {
			if (i + 1 < words.length) out.push(...words[++i].parts);
		} else if (v.startsWith("--title=") && text.startsWith("--title=", word.start)) {
			out.push(...clipFrom(word.parts, word.start + "--title=".length));
		} else if (v.startsWith("--body=") && text.startsWith("--body=", word.start)) {
			out.push(...clipFrom(word.parts, word.start + "--body=".length));
		} else if ((v.startsWith("-t") || v.startsWith("-b")) && v.length > 2 && text.startsWith(v.slice(0, 2), word.start)) {
			out.push(...clipFrom(word.parts, word.start + 2));
		} else if (v === "-F" || v === "--body-file") {
			if (i + 1 < words.length && words[++i].value === "-") readsStdin = true;
		} else if (v === "-F-" || v === "--body-file=-") {
			readsStdin = true;
		} else if (GH_VALUE_FLAGS.has(v)) {
			i++;
		}
	}
	if (readsStdin) for (const doc of heredocs) if (doc.body) out.push(doc.body);
	return out;
}

function searchSpans(text: string, words: readonly Word[], startAt: number, isRg: boolean): Span[] {
	const shortBool = isRg ? RG_SHORT_BOOL : GREP_SHORT_BOOL;
	const shortValue = isRg ? RG_SHORT_VALUE : GREP_SHORT_VALUE;
	const longBool = isRg ? RG_LONG_BOOL : GREP_LONG_BOOL;
	const longValue = isRg ? RG_LONG_VALUE : GREP_LONG_VALUE;

	// Fail closed if `rg` invokes an external preprocessor.
	if (isRg && words.some(w => w.value === "--pre" || w.value?.startsWith("--pre=") || w.value === "--pre-glob" || w.value?.startsWith("--pre-glob="))) return [];

	const out: Span[] = [];
	let hasExplicitPattern = false;
	let hasFilesFlag = false;
	let positionalAllowed = true;
	let afterDoubleDash = false;

	for (let i = startAt; i < words.length; i++) {
		const word = words[i];
		const v = word.value;
		if (afterDoubleDash) {
			if (!hasExplicitPattern && !hasFilesFlag && positionalAllowed) {
				out.push(...word.parts);
				hasExplicitPattern = true;
			}
			break;
		}
		if (v === undefined) {
			// Dynamic word (e.g. `"$(...)"` or safe `cat <<'EOF'`): could be the positional pattern.
			if (!hasExplicitPattern && !hasFilesFlag && positionalAllowed) {
				out.push(...word.parts);
				hasExplicitPattern = true;
			}
			break;
		}
		if (v === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (v === "-e" || v === "--regexp") {
			hasExplicitPattern = true;
			if (i + 1 < words.length) out.push(...words[++i].parts);
			continue;
		}
		if (v.startsWith("--regexp=") && text.startsWith("--regexp=", word.start)) {
			hasExplicitPattern = true;
			out.push(...clipFrom(word.parts, word.start + "--regexp=".length));
			continue;
		}
		if (v === "-f" || v === "--file") {
			hasExplicitPattern = true;
			i++;
			continue;
		}
		if (v.startsWith("--file=")) {
			hasExplicitPattern = true;
			continue;
		}
		if (isRg && v === "--files") {
			hasFilesFlag = true;
			continue;
		}
		if (v.startsWith("--")) {
			const eq = v.indexOf("=");
			if (eq >= 0) {
				const name = v.slice(0, eq);
				if (!longValue.has(name) && !longBool.has(name)) positionalAllowed = false;
			} else if (longBool.has(v)) {
				continue;
			} else if (longValue.has(v)) {
				i++;
			} else {
				// Unknown flag might take a separate value; do not guess the positional pattern.
				positionalAllowed = false;
			}
			continue;
		}
		if (v.startsWith("-") && v.length > 1) {
			let k = 1;
			let unknown = false;
			while (k < v.length) {
				const flag = v[k];
				if (flag === "e") {
					hasExplicitPattern = true;
					if (k === v.length - 1) {
						if (i + 1 < words.length) out.push(...words[++i].parts);
					} else if (text.startsWith(v.slice(0, k + 1), word.start)) {
						out.push(...clipFrom(word.parts, word.start + k + 1));
					}
					break;
				}
				if (flag === "f") {
					hasExplicitPattern = true;
					if (k === v.length - 1) i++;
					break;
				}
				if (shortBool.has(flag)) {
					k++;
				} else if (shortValue.has(flag)) {
					if (k === v.length - 1) i++;
					break;
				} else {
					unknown = true;
					break;
				}
			}
			if (unknown) positionalAllowed = false;
			continue;
		}
		// First positional argument is the pattern unless `-e`/`-f`/`--files` already settled it.
		if (!hasExplicitPattern && !hasFilesFlag && positionalAllowed) {
			out.push(...word.parts);
			hasExplicitPattern = true;
		}
		break;
	}
	return out;
}

/**
 * Character spans of non-executing text arguments in `text`: `git commit -m`/`--message` (or `-F - <<'EOF'`),
 * `git log --grep`, `rg`/`grep` patterns, and `gh pr`/`gh issue` `--title`/`--body` (or `-F - <<'EOF'`).
 */
export function inertTextSpans(text: string): Span[] {
	const spans: Span[] = [];
	for (const { words, heredocs, clean } of parseCommands(text)) {
		if (!clean || words.length === 0) continue;
		let at = 0;
		while (at < words.length && words[at].value !== undefined && ENV_ASSIGN.test(words[at].value!)) at++;
		const cmd = words[at]?.value;
		if (cmd === "git") spans.push(...gitSpans(text, words, heredocs, at + 1));
		else if (cmd === "gh") spans.push(...ghSpans(text, words, heredocs, at + 1));
		else if (cmd === "rg") spans.push(...searchSpans(text, words, at + 1, true));
		else if (cmd === "grep" || cmd === "egrep" || cmd === "fgrep") spans.push(...searchSpans(text, words, at + 1, false));
	}
	spans.sort((a, b) => a.start - b.start);
	return spans;
}
