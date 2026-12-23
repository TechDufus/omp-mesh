import path from "node:path";
import { editTargets } from "./hold";

const PUSH = "pushes to a git remote";
const GITHUB = "writes to GitHub";
const GITLAB = "writes to GitLab";
const DEPLOY = "deploys or publishes";
const HOST = "connects to another host";
const SETTINGS = "changes git or agent settings";
const SECRETS = "changes shell startup or credential files";

/** Ops of omp's forge tools that change nothing on the server; any other op is taken for a write. */
const GITHUB_READS: Record<string, true> = { repo_view: true, file_read: true, pr_checkout: true, search_issues: true, search_prs: true, search_code: true, search_commits: true, search_repos: true, run_watch: true };
const GITLAB_READS: Record<string, true> = {
	repo_view: true,
	file_read: true,
	issue_view: true,
	mr_checkout: true,
	mr_discussions: true,
	search_mrs: true,
	search_issues: true,
	search_code: true,
	search_commits: true,
	search_projects: true,
	pipeline_list: true,
	pipeline_view: true,
	pipeline_watch: true,
	job_log: true,
	ci_lint: true,
};

/** Options that may stand between a program and its subcommand; only those listed take the next word. */
const options = (...valued: string[]): string => `(?:\\s+(?:(?:${valued.join("|") || "(?!)"})\\s+[^\\s;&|]+|-{1,2}[^\\s;&|]+))*`;
const command = (program: string, rest: string): RegExp => new RegExp(`(?<![\\w.-])(?:${program})${rest}`);

const GIT = options("-C", "-c", "--git-dir", "--work-tree", "--namespace");
const GH = options("-R", "--repo", "--hostname");
const KUBE = options("-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--kube-context", "-f");
const PACKAGE = options("--cwd", "--prefix", "-C", "--filter", "-w", "--workspace");
const END = "(?![\\w.-])";
/** Where a shell or an argument list starts a program. */
const AT_START = "(?:^|[\\n;&|(`{'\"\\[]|\\b(?:sudo|exec|time|nohup|env|xargs|then|do)\\s)\\s*(?:\\S*/)?";

/**
 * What follows `git push` when it only shows what it would do. A flag another option takes as its value does not count, and
 * neither does a statement in which `--no-dry-run` or a variable could take it back.
 */
const DRY_RUN = `(?![^\\n;&|)]*(?:\\s--no-d|\\$))(?:\\s+(?!(?:-o|--push-option|--repo|--receive-pack|--exec)(?![\\w-]))[^\\s;&|#'"\`$()<>]+)*?\\s+(?:--dry-run|-n)(?=$|[\\s;&|)"'\\]\`])`;

const RULES: [RegExp, string][] = [
	[command("git", `${GIT}\\s+(?:push${END}(?!${DRY_RUN})|(?:send-pack|send-email|lfs\\s+push|subtree\\s+push|svn\\s+dcommit)${END})`), PUSH],
	[/\bjj\s+git\s+push\b/, PUSH],
	// An alias that pushes, however it is then called.
	[/\balias\.[\w-]+(?:\s*=\s*|\s+)["']?!?[^\n"';&|]*\bpush\b/, PUSH],
	[command("gh", `${GH}\\s+pr${GH}\\s+(?:create|new|merge|review|comment|close|reopen|edit|ready|lock|unlock|update-branch|revert)${END}`), GITHUB],
	[command("gh", `${GH}\\s+issue${GH}\\s+(?:create|new|close|reopen|comment|edit|delete|transfer|pin|unpin|lock|unlock|develop)${END}`), GITHUB],
	[command("gh", `${GH}\\s+(?:release${GH}\\s+(?:create|new|delete|edit|upload|delete-asset)|workflow${GH}\\s+(?:run|enable|disable)|run${GH}\\s+(?:rerun|cancel|delete))${END}`), GITHUB],
	[command("gh", `${GH}\\s+(?:secret|variable)${GH}\\s+(?:set|delete|remove)${END}`), GITHUB],
	[command("gh", `${GH}\\s+(?:repo${GH}\\s+(?:create|delete|edit|fork|rename|archive|unarchive|sync|deploy-key)|gist${GH}\\s+(?:create|edit|delete|rename)|label${GH}\\s+(?:create|edit|delete|clone))${END}`), GITHUB],
	[command("gh", `${GH}\\s+auth\\s+(?:login|logout|refresh|setup-git|switch)${END}`), SECRETS],
	[command("glab", `${GH}\\s+mr${GH}\\s+(?:create|new|merge|accept|approve|revoke|note|comment|close|reopen|update|delete|rebase)${END}`), GITLAB],
	[command("glab", `${GH}\\s+issue${GH}\\s+(?:create|new|close|reopen|note|comment|update|delete)${END}`), GITLAB],
	[command("glab", `${GH}\\s+(?:release${GH}\\s+(?:create|delete|upload)|ci${GH}\\s+(?:run|retry|delete|cancel|trigger)|variable${GH}\\s+(?:set|update|delete)|repo${GH}\\s+(?:create|delete|fork|transfer|archive))${END}`), GITLAB],
	[command("kubectl", `${KUBE}\\s+(?:apply|delete|create|replace|patch|scale|drain|rollout(?!\\s+(?:status|history)))${END}`), DEPLOY],
	[command("helm", `${KUBE}\\s+(?:install|upgrade|uninstall|delete|rollback)${END}`), DEPLOY],
	[command("terraform|tofu", `${options()}\\s+(?:apply|destroy)${END}`), DEPLOY],
	[command("docker|podman", `${options("-H", "--host", "--context")}(?:\\s+(?:image|compose|manifest))?\\s+push${END}`), DEPLOY],
	[command("docker|podman", `\\s[^\\n;&|]*\\bbuild\\b[^\\n;&|]*\\s--push${END}`), DEPLOY],
	[command("npm|pnpm|yarn|bun|cargo", `${PACKAGE}(?:\\s+npm)?\\s+publish${END}`), DEPLOY],
	[command("fly|flyctl", `${options("-a", "--app", "-c", "--config")}\\s+deploy${END}`), DEPLOY],
	[new RegExp(`${AT_START}vercel(?=\\s*(?:$|[\\n;&|)])|\\s+(?:deploy|promote|rollback|remove|rm|--prod|--yes|-y)${END})`), DEPLOY],
	[command("wrangler", `${options("-c", "--config", "-e", "--env")}(?:\\s+pages)?\\s+(?:deploy|publish|delete|rollback)${END}`), DEPLOY],
	[command("ansible-playbook", `(?![\\w.-])(?![^\\n;&|]*--(?:syntax-check|list-))`), DEPLOY],
	[new RegExp(`${AT_START}(?:ssh|sftp|mosh)\\s+(?!-V\\b)[^\\s;&|]`), HOST],
	[command("scp|rsync", `\\s[^\\n;&|]*?(?<=\\s|["'])(?:rsync://|(?:[\\w.-]+@)?[\\w.-]{2,}::?(?!//))`), HOST],
	[command("git", `${GIT}\\s+remote${options()}\\s+(?:add|set-url|set-head|remove|rm|rename)${END}`), SETTINGS],
	[command("git", `${GIT}\\s+config(?=[^\\n;&|]*\\s(?:--(?:add|unset|unset-all|replace-all|remove-section|rename-section|edit)|-e)${END})`), SETTINGS],
	[command("git", `${GIT}\\s+config${options("-f", "--file", "--type")}\\s+(?:(?:set|unset|edit|remove-section|rename-section)${END}|(?!(?:get|list|get-regexp)\\b)[\\w-]+\\.[^\\s;&|]+[ \\t]+(?![\\d]?>|[;&|#])[^\\s;&|])`), SETTINGS],
	[command("omp", `${options("--profile")}\\s+(?:config\\s+(?:set|reset)|plugin\\s+(?:install|uninstall|link|enable|disable|config))${END}`), SETTINGS],
];

const STARTUP: Record<string, true> = { ".bashrc": true, ".bash_profile": true, ".bash_login": true, ".bash_logout": true, ".profile": true, ".zshrc": true, ".zshenv": true, ".zprofile": true, ".zlogin": true, "config.fish": true };
const CREDENTIAL_FILES: Record<string, true> = { ".netrc": true, ".git-credentials": true, ".npmrc": true, ".pypirc": true, ".pgpass": true, "authorized_keys": true };
const CREDENTIAL_DIRS: Record<string, true> = { ".ssh": true, ".aws": true, ".gnupg": true, ".kube": true };

/** What changing this path would change; judged by its spelling. */
function protectedPath(target: string): string | undefined {
	let text = target.replace(/^file:\/\//, "").replace(/(?::(?:raw|conflicts|\d[\d,+-]*))+$/i, "");
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (agentDir && (text === agentDir || text.startsWith(`${agentDir}/`))) return SETTINGS;
	text = path.posix.normalize(text);
	const parts = text.split("/");
	const name = parts.at(-1) ?? "";
	if (STARTUP[name] === true) return SECRETS;
	if (CREDENTIAL_FILES[name] === true || parts.some(part => CREDENTIAL_DIRS[part] === true)) return SECRETS;
	if (/^\.env(?:\.(?!example$|sample$|template$)[\w.-]+)?$/.test(name) || /(?:^|\/)\.(?:docker\/config\.json|config\/(?:gh|glab-cli)\/)/.test(text)) return SECRETS;
	if (parts.includes(".git") || parts.includes(".omp") || name === ".gitconfig" || /(?:^|\/)\.config\/git(?:\/|$)/.test(text)) return SETTINGS;
	return undefined;
}

const WRITERS = /(?:^|[\n(`{]|\b(?:sudo|exec|xargs|then|do)\s)\s*(?:\S*\/)?(?:rm|mv|cp|ln|tee|touch|mkdir|rmdir|chmod|chown|truncate|install|patch|dd|rsync|sed\s+(?:-\S+\s+)*(?:-[a-zA-Z]*i|--in-place))(?![\w.-])/;
const CODE_WRITES = /\b(?:write|write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|remove|rmtree|rmSync|rename(?:Sync)?|replace|copy(?:file)?|chmod|makedirs|mkdir(?:Sync)?)\s*\(|\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?["'][rbt]*[wax+]/;

/**
 * The cheap disguises undone, as the shell would read them: `git pu''sh`, `"git" push`, `g\it`, and a variable holding the
 * program's name. Encodings, and names put together by a script, are not chased.
 */
function asShellReads(text: string): string {
	let out = text;
	for (const [, name, program] of text.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=["']?(?:[\w./-]*\/)?(git|gh|glab)["']?(?=$|[\s;&|)])/gm)) {
		out = out.replace(new RegExp(`\\$(?:\\{${name}\\}|${name}(?!\\w))`, "g"), program);
	}
	// Quotes around a bare word, then the backslash before a letter.
	return out.replace(/(["'])([\w.=-]*)\1/g, "$2").replace(/\\(?=[A-Za-z])/g, "");
}

/** A program that can write to a forge, and its arguments up to the end of the statement, quoted text included. */
const API_CALL = /(?<![\w.-])(gh|glab|curl|wget)(?![\w.-])((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\n;&|"'\\])*)/g;
const METHOD = /(?:^|\s)(?:-[a-zA-Z]*X\s*|--(?:method|request)(?:\s+|=))["']?([A-Za-z]+)/;

/** A call to a forge's API that changes something there. */
function apiWrite(program: string, args: string): string | undefined {
	let reason: string;
	let sends: boolean;
	const method = METHOD.exec(args)?.[1].toUpperCase();
	if (program === "gh" || program === "glab") {
		if (!/\sapi\s/.test(args)) return undefined;
		reason = program === "gh" ? GITHUB : GITLAB;
		// gh sends fields as a POST unless told otherwise.
		sends = /(?:^|\s)(?:-[a-zA-Z]*[fF]|--field|--raw-field|--input)(?=[\s="'\w])/.test(args);
	} else {
		if (/\b(?:api|uploads)\.github\.com\b/i.test(args)) reason = GITHUB;
		else if (/\bgitlab\.com\/api\//i.test(args)) reason = GITLAB;
		else return undefined;
		if (program === "wget") sends = /(?:^|\s)--(?:post-data|post-file|body-data|body-file)(?![\w-])/.test(args);
		// With `-G` the data goes into the address of a GET.
		else sends = /(?:^|\s)(?:-[a-zA-Z#]*[dFT]|--(?:data|form)[\w-]*|--upload-file|--json)(?=$|[\s="'@{\w])/.test(args) && !/(?:^|\s)(?:-[a-zA-Z]*G|--get)(?![\w-])/.test(args);
	}
	return (method ? method !== "GET" && method !== "HEAD" : sends) ? reason : undefined;
}

function textGate(source: string): string | undefined {
	const raw = source.replace(/\\\n/g, " ");
	// `["git", "push"]` reads as the command it runs.
	const loose = raw.replace(/["']\s*,\s*["']/g, " ");
	const spelled = asShellReads(loose);
	for (const [rule, reason] of RULES) if (rule.test(raw) || rule.test(loose) || rule.test(spelled)) return reason;
	for (const [, program, args] of spelled.matchAll(API_CALL)) {
		const reason = apiWrite(program, args);
		if (reason) return reason;
	}
	for (const statement of raw.split(/\n|;|&&|\|\||\|/)) {
		for (const match of statement.matchAll(/>{1,2}\|?\s*["']?([^\s"'<>;&|()]+)/g)) {
			const reason = protectedPath(match[1]);
			if (reason) return reason;
		}
		if (!WRITERS.test(statement) && !CODE_WRITES.test(statement)) continue;
		for (const word of statement.split(/[\s"'`()=,<>[\]{}]+/)) {
			const reason = word === "" ? undefined : protectedPath(word);
			if (reason) return reason;
		}
	}
	return undefined;
}

function targetGate(target: string): string | undefined {
	const text = target.trim().replace(/^\[(.*?)(?:#[0-9a-f]{4})?\]$/i, "$1");
	const scheme = /^([a-z][a-z0-9+.-]+):\/{1,2}/i.exec(text)?.[1].toLowerCase();
	if (scheme === "pr" || scheme === "issue") return GITHUB;
	if (scheme === "mr") return GITLAB;
	if (scheme === "ssh") return HOST;
	return scheme === undefined || scheme === "file" ? protectedPath(text) : undefined;
}

/** Why a call needs the person's yes once teammate text is in the conversation, in words for them. */
export function gateReason(toolName: string, input: Record<string, unknown>): string | undefined {
	switch (toolName) {
		case "bash":
			return typeof input.command === "string" ? textGate(input.command) : undefined;
		case "eval":
			return typeof input.code === "string" ? textGate(input.code) : undefined;
		case "github":
		case "gitlab": {
			const op = typeof input.op === "string" ? input.op : "";
			if (Object.hasOwn(toolName === "github" ? GITHUB_READS : GITLAB_READS, op)) return undefined;
			if (op === "pr_push" || op === "mr_push") return PUSH;
			return toolName === "github" ? GITHUB : GITLAB;
		}
		case "write":
			return typeof input.path === "string" ? targetGate(input.path) : undefined;
		case "edit":
		case "ast_edit":
		case "lsp": {
			if (toolName === "lsp" && input.action !== "rename_file" && input.action !== "rename" && input.action !== "code_actions") return undefined;
			const targets = toolName === "edit" ? editTargets(input) : [input.path, input.paths, input.file, input.new_name].flat();
			for (const target of targets) {
				const reason = typeof target === "string" ? targetGate(target) : undefined;
				if (reason) return reason;
			}
			return undefined;
		}
		default:
			return undefined;
	}
}
