/** One isolated headless omp (`--mode rpc`) with an extension, driven over stdio and, for the probes, the extension's loopback port. */
import { existsSync } from "node:fs";
import { mkdir, readFile, readlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type Captured, type ChatMessage, startFakeProvider, textOf } from "./fake-provider";
import type { SshHost } from "./ssh";

export interface Frame {
	type: string;
	id?: string;
	[key: string]: unknown;
}

export interface LogEntry {
	event: string;
	shim?: string;
	name?: string;
	reason?: string;
	refs?: string[];
	member?: string;
	provided?: boolean;
	msg?: { id: string; from: string; to: string; body: string; ts: number; broadcast?: boolean };
}

export interface ToolOutcome {
	text: string;
	isError: boolean;
	details: unknown;
}

/** Each says what it has seen when a wait runs out. */
export const witnesses = new Set<() => string>();

/** What is being waited for at this moment. */
const waits = new Set<{ what: string }>();

function testimony(): string[] {
	return [...witnesses].map(say => {
		try {
			return say();
		} catch (error) {
			// What was waited for matters more than the report on it.
			return `no report: ${error instanceof Error ? error.message : error}`;
		}
	});
}

/** For the end of a test: what it was still waiting for, which is so when its own limit struck first. */
export function unanswered(): string | undefined {
	if (waits.size === 0) return undefined;
	const what = [...waits].map(wait => wait.what).join(", and in that for ");
	waits.clear();
	return [`the test ended while it waited for ${what}`, ...testimony()].join("\n");
}

export async function until<T>(what: string, poll: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
	const end = Date.now() + ms;
	const wait = { what };
	waits.add(wait);
	try {
		for (;;) {
			const value = await poll();
			if (value !== undefined) return value;
			if (Date.now() > end) throw new Error([`timed out waiting for ${what}`, ...testimony()].join("\n"));
			await Bun.sleep(25);
		}
	} finally {
		waits.delete(wait);
	}
}

/** The environment omp gets: built from nothing, so no credential, profile or daemon variable of the caller leaks in. */
export function isolatedEnv(root: string, path: string): Record<string, string> {
	return {
		PATH: path,
		LANG: "C.UTF-8",
		HOME: join(root, "home"),
		XDG_CONFIG_HOME: join(root, "xdg/config"),
		XDG_DATA_HOME: join(root, "xdg/data"),
		XDG_STATE_HOME: join(root, "xdg/state"),
		XDG_CACHE_HOME: join(root, "xdg/cache"),
		XDG_RUNTIME_DIR: join(root, "run"),
		TMPDIR: join(root, "tmp"),
		PI_CODING_AGENT_DIR: join(root, "agent"),
		OMP_DAEMON_DIR: join(root, "daemon"),
		// Black hole for everything but the loopback fake provider.
		HTTP_PROXY: "http://127.0.0.1:9",
		HTTPS_PROXY: "http://127.0.0.1:9",
		NO_PROXY: "127.0.0.1,localhost",
	};
}

export interface StartOptions {
	project?: string;
	/** YAML appended to `config.yml`. */
	config?: string;
	env?: Record<string, string>;
	/** Keep extension dialogs on, as `extension_ui_request` frames. */
	ui?: boolean;
	/** Run under this omp profile instead of an explicit agent directory. */
	profile?: string;
	/** False for an extension that opens no control port and writes no log. */
	control?: boolean;
	/** Load what was installed with `omp plugin`, and not the extension's file. */
	installed?: boolean;
	/** The source of another extension, which omp loads before this one. */
	ahead?: string;
	/** More arguments, such as `--continue`. */
	args?: string[];
	/** Further models of the fake provider: YAML list entries as they stand under `models:`. */
	models?: string;
	/** Run on this machine instead; every path is then one there. */
	host?: SshHost;
}

/** Makes the fake provider at `url` the only model of the agent directory. */
export async function configureOmp(
	agentDir: string,
	url: string,
	config = "",
	api = "openai-completions",
	compat = "supportsDeveloperRole: true",
	write: (file: string, text: string) => Promise<unknown> = (file, text) => Bun.write(file, text),
	models = "",
): Promise<void> {
	// The default compat keeps omp's `developer` messages apart from `user` ones where the adapter does. The Anthropic
	// client appends `/v1/messages` itself.
	await write(
		join(agentDir, "models.yml"),
		`providers:\n  fake:\n    baseUrl: ${url}${api === "anthropic-messages" ? "" : "/v1"}\n    auth: none\n    api: ${api}\n    models:\n      - id: fake-model\n        contextWindow: 128000\n        maxTokens: 4096\n        compat:\n          ${compat}\n${models}`,
	);
	await write(join(agentDir, "config.yml"), `modelRoles:\n  default: fake/fake-model\n${config}`);
}

export async function startOmp(
	command: string[],
	root: string,
	name: string,
	path: string,
	extension: string,
	api = "openai-completions",
	compat = "supportsDeveloperRole: true",
	{ project = join(root, "project"), config = "", env: extraEnv = {}, ui = false, profile, control = true, installed = false, ahead, args = [], host, models }: StartOptions = {},
) {
	const env: Record<string, string> = { ...isolatedEnv(root, path), ...extraEnv };
	const agentDir = profile ? join(env.HOME, ".omp/profiles", profile, "agent") : env.PI_CODING_AGENT_DIR;
	if (profile) {
		delete env.PI_CODING_AGENT_DIR;
		env.OMP_PROFILE = profile;
	}
	const dirs = [env.HOME, env.XDG_RUNTIME_DIR, env.TMPDIR, agentDir, env.OMP_DAEMON_DIR, project];
	if (host) await host.mkdir(dirs);
	else for (const dir of dirs) await mkdir(dir, { recursive: true, mode: 0o700 });
	const write = async (file: string, text: string) => void (await (host ? host.write(file, text) : Bun.write(file, text)));
	const provider = startFakeProvider();
	await host?.forward(Number(new URL(provider.url).port));
	// Each instance gets its own provider, so its own models.yml is read at boot before the next instance rewrites it.
	await configureOmp(agentDir, provider.url, config, api, compat, write, models);

	const logFile = join(root, `${name}.log.jsonl`);
	const portFile = join(root, `${name}.port`);
	const pidFile = join(root, `${name}.pid`);
	const aheadFile = join(root, `${name}.ahead.js`);
	if (ahead) await write(aheadFile, ahead);
	const full = { ...env, PROBE_LOG: logFile, PROBE_PORT_FILE: portFile };
	const argv = [
		...command,
		...["--mode", "rpc", ...(ui ? [] : ["--no-ui"]), "--auto-approve", "--no-skills", "--no-rules"],
		...["--model", "fake/fake-model", ...(installed ? [] : ["--no-extensions", ...(ahead ? ["-e", aheadFile] : []), "-e", extension])],
		...args,
	];
	const proc = Bun.spawn(host ? host.argv(argv, project, full, pidFile) : argv, { ...(host ? {} : { cwd: project, env: full }), stdin: "pipe", stdout: "pipe", stderr: "pipe" });

	const frames: Frame[] = [];
	const arrived: number[] = [];
	const stderr = new Response(proc.stderr).text();
	void (async () => {
		let buffered = "";
		const decoder = new TextDecoder();
		for await (const bytes of proc.stdout) {
			buffered += decoder.decode(bytes, { stream: true });
			const lines = buffered.split("\n");
			buffered = lines.pop()!;
			for (const line of lines) {
				if (!line.trim()) continue;
				frames.push(JSON.parse(line) as Frame);
				arrived.push(Date.now());
			}
		}
	})();

	const frame = (what: string, from: number, match: (f: Frame) => boolean, ms?: number) =>
		until(
			what,
			async () => {
				const found = frames.slice(from).find(match);
				if (!found && proc.exitCode !== null) throw new Error(`omp exited ${proc.exitCode}: ${await stderr}`);
				return found;
			},
			ms,
		);

	let seq = 0;
	const send = (command: Frame) => {
		proc.stdin.write(`${JSON.stringify(command)}\n`);
		proc.stdin.flush();
	};
	/** An RPC command and its response. */
	const rpc = async (type: string, body: Record<string, unknown> = {}) => {
		const id = `c${++seq}`;
		send({ id, type, ...body });
		const response = await frame(type, 0, f => f.type === "response" && f.id === id);
		if (response.success !== true) throw new Error(`${type} failed: ${JSON.stringify(response)}`);
		return (response.data ?? {}) as Record<string, unknown>;
	};

	// Several start at once on a busy machine, and none of the tests is about how long that takes.
	await frame("ready", 0, f => f.type === "ready", 90_000);
	const port = control ? await until("extension port", async () => (existsSync(portFile) ? await readFile(portFile, "utf8") : undefined)) : "";
	await rpc("get_state");

	const omp = {
		pid: proc.pid,
		frames,
		/** When each of `frames` came. */
		arrived,
		/** A raw frame to omp, for answers that are not commands. */
		send,
		requests: provider.requests as Captured[],
		rpc,
		frame,
		/** An operation of the probe extension. */
		async ctl<T = Record<string, unknown>>(op: string, body: Record<string, unknown> = {}): Promise<T> {
			const response = await fetch(`http://127.0.0.1:${port}/${op}`, { method: "POST", body: JSON.stringify(body) });
			return (await response.json()) as T;
		},
		async log(): Promise<LogEntry[]> {
			const text = existsSync(logFile) ? await readFile(logFile, "utf8") : "";
			return text.split("\n").filter(Boolean).map(line => JSON.parse(line) as LogEntry);
		},
		async delivered(shim: string) {
			return (await omp.log()).flatMap(e => (e.event === "deliver" && e.shim === shim && e.msg ? [e.msg] : []));
		},
		/** Starts a turn in which the fake model makes these tool calls in order; `done` settles with the run. */
		turn(steps: [string, object][], note = "") {
			const id = `p${++seq}`;
			const mark = frames.length;
			send({ id, type: "prompt", message: `${note}SCRIPT:${JSON.stringify(steps)}` });
			return {
				mark,
				started: (tool: string) => frame(`${tool} start`, mark, f => f.type === "tool_execution_start" && f.toolName === tool),
				done: (ms?: number) => frame("prompt_result", mark, f => f.type === "prompt_result" && f.id === id, ms),
				outcomes(): ToolOutcome[] {
					return frames
						.slice(mark)
						.filter(f => f.type === "tool_execution_end")
						.map(f => {
							const result = f.result as { content?: unknown; details?: unknown };
							return { text: textOf(result.content), isError: f.isError === true, details: result.details };
						});
				},
			};
		},
		/** One tool call made by the model, as the model sees its result. */
		async tool(name: string, args: object): Promise<ToolOutcome> {
			const turn = omp.turn([[name, args]]);
			await turn.done();
			const outcome = turn.outcomes()[0];
			const seen = omp.requests.at(-1)!.messages.findLast(m => m.role === "tool");
			// What reached the model, not what the host event carried.
			return { ...outcome, text: textOf(seen?.content) };
		},
		/** The first message holding `marker` in any request from index `from` on, with the roles ahead of it. */
		findMessage(marker: string, from = 0): { message: ChatMessage; before: string[] } | undefined {
			for (const { messages } of omp.requests.slice(from)) {
				const at = messages.findIndex(m => textOf(m.content).includes(marker));
				if (at >= 0) return { message: messages[at], before: messages.slice(Math.max(0, at - 3), at).map(m => m.role) };
			}
			return undefined;
		},
		/** Dies as in a crash or a power cut: no shutdown handler runs. */
		async kill(): Promise<void> {
			// Ending only the local ssh would let omp there shut down in good order.
			if (host && proc.exitCode === null) await host.sh(`kill -9 "$(cat '${pidFile}')"`).catch(() => {});
			proc.kill(9);
			await proc.exited;
			provider.stop();
		},
		/** Closes stdin, the RPC shutdown path. */
		async close(): Promise<{ code: number; ms: number; stderr: string }> {
			const started = Date.now();
			proc.stdin.end();
			const hung = setTimeout(() => proc.kill(9), 20_000);
			const code = await proc.exited;
			clearTimeout(hung);
			provider.stop();
			return { code, ms: Date.now() - started, stderr: await stderr };
		},
	};
	return omp;
}

export type Omp = Awaited<ReturnType<typeof startOmp>>;

/** Processes still carrying `root` in their environment or cwd: only ever ones this probe started. */
export async function leftovers(root: string): Promise<{ pid: number; command: string }[]> {
	const found: { pid: number; command: string }[] = [];
	for (const entry of await readdir("/proc")) {
		const pid = Number(entry);
		if (!pid || pid === process.pid) continue;
		try {
			const environ = await readFile(`/proc/${pid}/environ`, "utf8");
			const cwd = await readlink(`/proc/${pid}/cwd`);
			if (!environ.includes(root) && !cwd.startsWith(root)) continue;
			found.push({ pid, command: (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").join(" ").trim() });
		} catch {
			// Gone, or another user's process.
		}
	}
	return found;
}
