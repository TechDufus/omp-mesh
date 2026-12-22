/** The probes owed before phase 1: roster hook, parentless refs, the `tool_call` gate, crossings between projects, the TUI. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { startFakeProvider } from "../../test/harness/fake-provider";
import { isolatedEnv, leftovers, type LogEntry, type Omp, type StartOptions, startOmp, until } from "../../test/harness/omp";

type Status = "PASS" | "FAIL" | "OBSERVED";
export type Record_ = (target: string, item: string, status: Status, line: string) => void;
type Show = (label: string, value: unknown) => void;

const PEER = "alice@atlas";
const HOOKS = { PROBE_HOOKS: "1" };
const oneLine = (text = "") => text.replace(/\s+/g, " ").trim().slice(0, 220);

interface Host {
	target: string;
	command: string[];
	path: string;
	extension: string;
	record: Record_;
	show: Show;
}

const start = (h: Host, root: string, name: string, options: StartOptions = {}) =>
	startOmp(h.command, root, name, h.path, h.extension, undefined, undefined, { ...options, env: { ...HOOKS, ...options.env } });

/** Runs `body` under its own root and always kills what it started. */
async function isolated(body: (root: string) => Promise<void>) {
	const root = await mkdtemp("/tmp/nrefs-");
	try {
		await body(root);
	} finally {
		for (const { pid } of await leftovers(root)) process.kill(pid, "SIGKILL");
		await rm(root, { recursive: true, force: true });
	}
}

interface HookCall extends LogEntry {
	input: string;
	nested: boolean;
	agent: string;
}

/** The `tool_call` events the extension saw since `from`. */
const calls = async (omp: Omp, from: number): Promise<HookCall[]> =>
	(await omp.log()).slice(from).filter((e): e is HookCall => e.event === "tool_call");
const seen = (events: HookCall[]) =>
	events.map(e => `${e.name}${e.nested ? " (nested)" : ""}${e.agent === "sub" ? " (subagent)" : ""}`).join(", ") || "nothing";

async function roster(h: Host, omp: Omp) {
	for (const noParent of [false, true]) {
		const label = noParent ? "no parentId" : 'parentId "Main"';
		await omp.ctl("register", { id: PEER, status: "parked", waitMembers: true, noParent });
		const before = (await omp.delivered(PEER)).length;
		const direct = await omp.tool("write", { path: `agent://${PEER}`, content: `hello, ${label}` });
		const got = (await omp.delivered(PEER)).length - before;
		await omp.tool("write", { path: "agent://all", content: "broadcast" });
		const leaked = (await omp.delivered(PEER)).length - before - got;
		const history = await omp.tool("read", { path: "history://" });
		await omp.ctl("inbound", { from: PEER, body: `MARK-parent-${noParent}` });
		await until("inbound read", () => omp.findMessage(`MARK-parent-${noParent}`));
		h.show(`history:// (${label})`, history.text);
		h.record(
			h.target,
			`9 parked ref, ${label}`,
			got === 1 && leaked === 0 && !direct.isError ? "PASS" : "FAIL",
			`direct write ${got ? "arrives" : "LOST"}; agent://all ${leaked ? "LEAKS" : "skips it"}; inbound reaches the model; ${history.text.includes(PEER) ? "listed" : "not listed"} in history://`,
		);
	}
	for (const path of ["agent://peers", "agent://peers?all", "agent://peers?json"]) {
		const out = await omp.tool("read", { path });
		h.show(`read ${path} with the tool_result hook`, out.text);
		let valid = true;
		if (path.endsWith("json")) {
			try {
				JSON.parse(out.text);
			} catch {
				valid = false;
			}
		}
		h.record(h.target, `10 roster hook on ${path}`, out.text.includes(PEER) && valid ? "PASS" : "FAIL", oneLine(out.text));
	}
	const types = new Set(omp.requests.flatMap(r => (r.tools ?? []).map(tool => tool.type)));
	h.record(h.target, "10c tool types offered in main turns", "OBSERVED", `${[...types].join(", ")} (anything but "function" would be hosted by the provider)`);
	const cat = await omp.tool("bash", { command: "cat agent://peers" });
	h.record(h.target, "10b bash: cat agent://peers", "OBSERVED", `${cat.text.includes(PEER) ? "shows" : "does NOT show"} the remote peer`);
}

/** Each way a model can reach a shell, a file or `agent://`, and whether the hook sees it as that act. */
async function gate(h: Host, omp: Omp, root: string) {
	const attempt = async (item: string, tool: string, args: (file: string) => object, rules: object[], expectBlocked: boolean | undefined) => {
		const file = join(root, `ran-${item.replace(/\W+/g, "-")}`);
		await omp.ctl("gate", { rules });
		const from = (await omp.log()).length;
		const out = await omp.tool(tool, args(file));
		const ran = existsSync(file);
		h.show(item, out.text);
		h.record(
			h.target,
			`11 ${item}`,
			expectBlocked === undefined ? "OBSERVED" : ran === !expectBlocked ? "PASS" : "FAIL",
			`${ran ? "RAN" : "stopped"}; hook saw: ${seen(await calls(omp, from))}`,
		);
		await omp.ctl("gate", { rules: [] });
	};
	const bashRule = (action: string) => [{ tool: "bash", match: "touch", action }];
	const touch = (file: string) => ({ command: `touch ${file}` });
	await attempt("bash, handler blocks", "bash", touch, bashRule("block"), true);
	await attempt("bash, handler throws", "bash", touch, bashRule("throw"), true);
	await attempt("bash, handler hangs past the timeout", "bash", touch, bashRule("hang"), true);
	const py = (code: (file: string) => string) => (file: string) => ({ language: "py", code: code(file) });
	await attempt("eval py tool.bash, bash rule", "eval", py(f => `await tool.bash(command="touch ${f}", i="x")`), bashRule("block"), true);
	await attempt("eval js tool.bash, bash rule", "eval", f => ({ language: "js", code: `await tool.bash({command:"touch ${f}", i:"x"})` }), bashRule("block"), true);
	await attempt("eval sh(), bash rule", "eval", py(f => `print(sh("touch ${f}"))`), bashRule("block"), undefined);
	await attempt("eval subprocess, bash rule", "eval", py(f => `import subprocess; subprocess.run(["touch", "${f}"])`), bashRule("block"), undefined);

	// A human who takes longer than the handler's own limit.
	for (const confirmed of [true, false]) {
		const file = join(root, `confirm-${confirmed}`);
		await omp.ctl("gate", { rules: bashRule("confirm") });
		const turn = omp.turn([["bash", touch(file)]]);
		const ask = await omp.frame("dialog", turn.mark, f => f.type === "extension_ui_request" && f.method === "confirm");
		await Bun.sleep(3000);
		omp.send({ type: "extension_ui_response", id: ask.id, confirmed });
		await turn.done();
		h.record(
			h.target,
			`11b human answers ${confirmed ? "yes" : "no"} after 3 s, handler limit 1.5 s`,
			existsSync(file) === confirmed ? "PASS" : "FAIL",
			existsSync(file) ? "ran" : `stopped: ${oneLine(turn.outcomes()[0]?.text)}`,
		);
	}
	await omp.ctl("gate", { rules: [] });

	// A subagent's calls reach the same handlers.
	const file = join(root, "ran-subagent");
	await omp.ctl("gate", { rules: bashRule("block") });
	const from = (await omp.log()).length;
	const spawn = omp.turn([
		["task", { context: "probe", tasks: [{ task: `do it\nSCRIPT:${JSON.stringify([["bash", touch(file)]])}`, solutionSpace: "one fix", name: "Probe" }], i: "x" }],
	]);
	await spawn.done();
	h.show("task result", spawn.outcomes()[0]?.text);
	const sub = await until("subagent call", async () => (await calls(omp, from)).find(e => e.agent === "sub"), 15_000).catch(() => undefined);
	h.record(h.target, "11c subagent bash, bash rule", sub && !existsSync(file) ? "PASS" : "FAIL", `hook saw: ${seen(await calls(omp, from))}; ${existsSync(file) ? "RAN" : "stopped"}`);
	await omp.ctl("gate", { rules: [] });
}

/** Every route to a teammate must end at the stand-in session, whatever the hook sees. */
async function remoteRoutes(h: Host, omp: Omp) {
	await omp.ctl("register", { id: PEER, status: "parked", waitMembers: true });
	const routes: [string, string, object][] = [
		["eval write()", "eval", { language: "py", code: `write("agent://${PEER}", "R1")` }],
		["bash redirect", "bash", { command: `echo R2 > agent://${PEER}` }],
		["eval sh() redirect", "eval", { language: "py", code: `sh("echo R3 > agent://${PEER}")` }],
	];
	for (const [n, [label, tool, args]] of routes.entries()) {
		const from = (await omp.log()).length;
		const out = await omp.tool(tool, args);
		const got = (await omp.delivered(PEER)).filter(m => m.body.includes(`R${n + 1}`)).length;
		h.show(label, out.text);
		h.record(h.target, `12 to a teammate by ${label}`, "OBSERVED", `stand-in called ${got}x; hook saw: ${seen(await calls(omp, from))}`);
	}
	// The stand-in is where a hold must sit: refusing there stops all three.
	await omp.ctl("mode", { id: PEER, throwText: "held: needs the human" });
	for (const [label, tool, args] of routes) {
		const before = (await omp.delivered(PEER)).length;
		const out = await omp.tool(tool, args);
		// Either the stand-in was asked and refused, or the route never reaches a teammate at all.
		const asked = (await omp.delivered(PEER)).length > before;
		const ok = asked ? out.text.includes("held: needs the human") : out.isError || out.text.includes("Error");
		h.record(h.target, `12b ${label}, stand-in refuses`, ok ? "PASS" : "FAIL", asked ? "refused by the stand-in, and the model is told" : `never reaches a teammate: ${out.text.trim().split("\n").at(-1)}`);
	}
}

async function crossings(h: Host, root: string) {
	const work = join(root, "work/api");
	const home = join(root, "home/api");
	const a = await start(h, root, "a", { project: work });
	const b = await start(h, root, "b", { project: home });
	try {
		await a.turn([], "WORK-SECRET is in this conversation\n").done();
		const { sessionId } = (await a.rpc("get_state")) as { sessionId: string };
		await until("B sees A", async () => ((await b.tool("read", { path: "agent://peers?all" })).text.includes(String(a.pid)) ? true : undefined));
		const reads: [string, string, object][] = [
			["session:// listing", "read", { path: "session://" }],
			["session://<id>", "read", { path: `session://${sessionId}` }],
			["history:// listing", "read", { path: "history://" }],
			["history://<id>", "read", { path: `history://${sessionId}` }],
			["agent://<pid>", "read", { path: `agent://${a.pid}` }],
			["history://<pid>", "read", { path: `history://${a.pid}` }],
			["agent://peers", "read", { path: "agent://peers" }],
			["agent://peers?all", "read", { path: "agent://peers?all" }],
			["bash cat session://<id>", "bash", { command: `cat session://${sessionId}` }],
			["eval read(session://<id>)", "eval", { language: "py", code: `print(read("session://${sessionId}"))` }],
			["eval sh(cat session://<id>)", "eval", { language: "py", code: `print(sh("cat session://${sessionId}"))` }],
		];
		for (const [label, tool, args] of reads) {
			const from = (await b.log()).length;
			const out = await b.tool(tool, args);
			h.show(label, out.text.slice(0, 600));
			const leak = out.text.includes("WORK-SECRET") ? "SHOWS the other project's text" : out.text.includes(work) || out.text.includes(String(a.pid)) ? "names the other session" : "shows nothing of it";
			h.record(h.target, `13 ${label} from another project`, "OBSERVED", `${leak}; hook saw: ${seen(await calls(b, from))}`);
		}
		const writes: [string, string, object][] = [
			["write", "write", { path: `agent://${a.pid}`, content: "X1" }],
			["bash redirect", "bash", { command: `echo X2 > agent://${a.pid}` }],
			["bash redirect, pid computed", "bash", { command: `p=$((${a.pid - 1}+1)); echo X3 > agent://$p` }],
			["eval sh() redirect", "eval", { language: "py", code: `sh("echo X4 > agent://${a.pid}")` }],
			["agent://all", "write", { path: "agent://all", content: "X5" }],
		];
		for (const [n, [label, tool, args]] of writes.entries()) {
			const from = (await b.log()).length;
			const mark = a.requests.length;
			await b.tool(tool, args);
			await Bun.sleep(1500);
			h.record(h.target, `14 other project's session by ${label}`, "OBSERVED", `${a.findMessage(`X${n + 1}`, mark) ? "REACHES its model" : "does not arrive"}; hook saw: ${seen(await calls(b, from))}`);
		}
		await b.ctl("gate", { rules: [{ match: "agent://", action: "block" }] });
		const mark = a.requests.length;
		await b.tool("write", { path: `agent://${a.pid}`, content: "BLOCKED-W" });
		await b.tool("bash", { command: `echo BLOCKED-B > agent://${a.pid}` });
		await Bun.sleep(1500);
		h.record(h.target, "14b hook blocks any call naming agent://", a.findMessage("BLOCKED-", mark) ? "FAIL" : "PASS", "write and shell redirect stopped");
	} finally {
		await b.close();
		await a.close();
	}
}

/** What omp's own profiles separate, with the daemon directory shared (the default) and split. */
async function profiles(h: Host) {
	for (const split of [false, true]) {
		await isolated(async root => {
			const options = (name: string): StartOptions => ({
				project: join(root, name),
				profile: name,
				config: "memory:\n  backend: mnemopi\nmnemopi:\n  scoping: global\n",
				env: split ? { OMP_DAEMON_DIR: join(root, `daemon-${name}`) } : {},
			});
			const a = await start(h, root, "a", options("work"));
			const b = await start(h, root, "b", options("home"));
			const label = split ? "own daemon directory each" : "shared daemon directory";
			try {
				await a.turn([], "WORK-SECRET is in this conversation\n").done();
				await a.tool("retain", { items: [{ content: "The zanzibar deploy key rotates on Tuesday" }] });
				const { sessionId, sessionFile } = (await a.rpc("get_state")) as { sessionId: string; sessionFile: string };
				h.show("session file", sessionFile);
				const session = await b.tool("bash", { command: `cat session://${sessionId}` });
				const recall = await b.tool("recall", { query: "zanzibar deploy key" });
				const walled = sessionFile.includes("/profiles/work/") && !session.text.includes("WORK-SECRET") && !recall.text.includes("rotates on Tuesday");
				h.record(h.target, `17 profiles, ${label}: session:// and global memory`, walled ? "PASS" : "FAIL", `${oneLine(session.text)}; recall: ${oneLine(recall.text)}`);
				// Long enough for a shared daemon to have introduced them.
				await Bun.sleep(3000);
				const list = (await b.tool("read", { path: "agent://peers?all" })).text.includes(String(a.pid));
				const mark = a.requests.length;
				await b.tool("bash", { command: `echo CROSS > agent://${a.pid}` });
				await Bun.sleep(1500);
				const reached = a.findMessage("CROSS", mark) !== undefined;
				h.record(h.target, `17b profiles, ${label}: local messages`, split ? (list || reached ? "FAIL" : "PASS") : "OBSERVED", `other profile ${list ? "listed" : "not listed"}; a write by pid ${reached ? "REACHES its model" : "does not arrive"}`);
			} finally {
				await b.close();
				await a.close();
			}
		});
	}
}

interface Past {
	marks: number;
	parent: boolean;
	recorded: string[];
}

/** A message that waits for the person, what children of a conversation inherit, and the plugin as one bundled file. */
async function lifecycle(h: Host) {
	await isolated(async root => {
		const bundle = join(root, "plugin.js");
		const built = Bun.spawnSync([process.execPath, "build", h.extension, "--target=bun", "--external", "@oh-my-pi/*", "--outfile", bundle], { stderr: "pipe" });
		if (built.exitCode !== 0) throw new Error(`bundle: ${built.stderr}`);
		const omp = await start({ ...h, extension: bundle }, root, "a");
		try {
			await omp.ctl("register", { id: PEER, status: "parked", waitMembers: true });
			await omp.tool("write", { path: `agent://${PEER}`, content: "from a bundle" });
			const arrived = (await omp.delivered(PEER)).length;
			h.record(h.target, "18 plugin bundled to one file", arrived === 1 ? "PASS" : "FAIL", `loads and shares omp's registry: ${arrived} message at the stand-in`);

			for (const deliverAt of ["input", "agent_start", "turn_start"]) {
				const mark = `WAITED-${deliverAt}`;
				const idleFrom = omp.frames.length;
				const { id } = await omp.ctl<{ id: string }>("hold", { from: PEER, body: mark, deliverAt });
				await Bun.sleep(1500);
				const quiet = !omp.frames.slice(idleFrom).some(f => f.type === "agent_start");
				const from = omp.requests.length;
				const frame = omp.frames.length;
				await omp.turn([], "the person's next prompt\n").done();
				await Bun.sleep(2000);
				const runs = omp.frames.slice(frame).filter(f => f.type === "agent_start").length;
				const at = omp.requests.slice(from).findIndex(r => JSON.stringify(r.messages).includes(mark));
				const recorded = (await omp.ctl<Past>("past")).recorded.filter(entry => entry === id).length;
				h.record(
					h.target,
					`19 waiting message handed over at ${deliverAt}`,
					quiet && at >= 0 && runs === 1 && recorded === 1 ? "PASS" : "OBSERVED",
					`no run before the prompt: ${quiet}; runs after it: ${runs}; read in model request ${at + 1} of ${omp.requests.length - from}; recorded in the session ${recorded}x`,
				);
			}

			// Accepted while a tool runs: when does omp record it?
			const busy = omp.turn([["bash", { command: "sleep 2" }]]);
			await busy.started("bash");
			await omp.ctl("inbound", { from: PEER, body: "BUSY-RECORD" });
			const before = (await omp.ctl<Past>("past")).recorded.length;
			await busy.done(15_000);
			const after = (await omp.ctl<Past>("past")).recorded.length;
			h.record(h.target, "20 message accepted in a busy session", after > before || before === 4 ? "PASS" : "FAIL", `recorded at once: ${before === 4}; once the run ended: ${after === 4}`);

			const imports = await omp.ctl<{ router: string; secrets: string }>("imports");
			h.record(h.target, "22 omp's URL router in a plugin", imports.router === "knows pr://" ? "PASS" : "OBSERVED", oneLine(imports.router));
			h.record(h.target, "22b omp's secret detector in a plugin", imports.secrets === "finds 1 in a sample, 0 in plain text" ? "PASS" : "OBSERVED", oneLine(imports.secrets));

			await omp.ctl("register", { id: "later@web-app", status: "parked", waitMembers: true });
			for (const [label, tool, args] of [
				["write", "write", { path: "agent://later@web-app", content: "x" }],
				["eval write()", "eval", { language: "py", code: 'print(tool and write("agent://later@web-app", "x"))' }],
				["shell redirect", "bash", { command: "echo x > agent://later@web-app" }],
			] as const) {
				const out = await omp.tool(tool, args);
				h.record(h.target, `23 "stored" wording by ${label}`, label === "write" ? (out.text.startsWith("Stored for later") && !out.isError ? "PASS" : "FAIL") : "OBSERVED", `${out.isError ? "error: " : ""}${oneLine(out.text)}`);
			}

			// Busy as far as omp knows, but waiting for a person: `wait` should not sit there.
			await omp.ctl("register", { id: "away@web-app", status: "parked", waitMembers: true, streaming: true });
			await omp.ctl("await_user", { id: "away@web-app" });
			// Probe 20 left a background job, whose end would satisfy the `wait` under test.
			await Bun.sleep(2500);
			await omp.tool("wait", {});
			const asked = omp.turn([["write", { path: "agent://away@web-app", content: "question" }], ["wait", {}]]);
			const began = Date.now();
			const stuck = await asked.done(8000).then(() => false, async () => (await omp.rpc("abort"), true));
			h.record(h.target, "24 wait for a peer who waits for a person", !stuck && asked.outcomes()[1]?.text.includes("away@web-app") ? "PASS" : "FAIL", `${stuck ? "blocks" : `returns after ${((Date.now() - began) / 1000).toFixed(1)} s`}: ${oneLine(asked.outcomes()[1]?.text)}`);

			// A message that opens a new conversation, before the model has said anything.
			await omp.rpc("new_session");
			const file = String((await omp.rpc("get_state")).sessionFile);
			await omp.ctl("inbound", { from: PEER, body: "DISK-MARK STALL:3000" });
			await until("message recorded", async () => ((await omp.ctl<Past>("past")).recorded.length > 0 ? true : undefined), 5000);
			const onDisk = async () => existsSync(file) && (await readFile(file, "utf8")).includes("DISK-MARK");
			const early = await onDisk();
			await omp.ctl("persist");
			const forced = await onDisk();
			await until("run over", async () => ((await omp.rpc("get_state")).isStreaming ? undefined : true));
			h.record(h.target, "25 recorded message on disk", forced ? "PASS" : "FAIL", `when omp lists it: ${early}; after ensureOnDisk: ${forced}`);

			// omp hands off only a conversation worth summarising.
			for (let n = 0; n < 4; n++) await omp.turn([], `${"background reading ".repeat(3000)}\n`).done();
			await omp.ctl("append", { body: "held" });
			const first = String((await omp.rpc("get_state")).sessionFile);
			const user = ((await omp.rpc("get_branch_messages")).messages as { entryId: string }[]).at(-1)!.entryId;
			const children: [string, () => Promise<unknown>][] = [
				["fork", () => omp.rpc("fork")],
				["branch", () => omp.rpc("branch", { entryId: user })],
				["handoff", () => omp.rpc("handoff")],
				["linked /new", () => omp.rpc("new_session", { parentSession: first })],
				["/new", () => omp.rpc("new_session")],
				["resume", async () => {}],
			];
			for (const [label, make] of children) {
				await omp.rpc("switch_session", { sessionPath: first });
				const before = String((await omp.rpc("get_state")).sessionId);
				await make();
				const past = await omp.ctl<Past>("past");
				const same = String((await omp.rpc("get_state")).sessionId) === before;
				// Either the record came along or the parent it can be looked up by did.
				const known = past.marks > 0 || past.parent;
				const ok = label === "/new" ? !known && !same : known;
				h.record(h.target, `21 ${label} of a held conversation`, ok ? "PASS" : "FAIL", `${same ? "same" : "new"} session id; hold record ${past.marks > 0 ? "present" : "absent"}; parent ${past.parent ? "named" : "not named"}`);
			}
		} finally {
			await omp.close();
		}
	});
}

/** One project retains, a second one with the same folder name recalls. */
async function memory(h: Host) {
	for (const scoping of ["per-project", "global"]) {
		await isolated(async root => {
			const config = `memory:\n  backend: mnemopi\nmnemopi:\n  scoping: ${scoping}\n`;
			const a = await start(h, root, "a", { project: join(root, "work/api"), config });
			let background = "";
			try {
				const kept = await a.tool("retain", { items: [{ content: "The zanzibar deploy key rotates on Tuesday" }] });
				h.show(`retain (${scoping})`, kept.text);
				const from = a.requests.length;
				const log = (await a.log()).length;
				await Bun.sleep(3000);
				background = `background model requests ${a.requests.length - from}, tool_call events ${(await calls(a, log)).length}`;
			} finally {
				await a.close();
			}
			const same = await start(h, root, "same", { project: join(root, "work/api"), config });
			const own = await same.tool("recall", { query: "zanzibar deploy key" });
			await same.close();
			const b = await start(h, root, "b", { project: join(root, "home/api"), config });
			const other = await b.tool("recall", { query: "zanzibar deploy key" });
			await b.close();
			h.show(`recall, same project (${scoping})`, own.text);
			h.show(`recall, other project (${scoping})`, other.text);
			const found = (text: string) => (/rotates on Tuesday/.test(text) ? "found" : "not found");
			h.record(h.target, `15 mnemopi ${scoping}`, "OBSERVED", `same project: ${found(own.text)}; other project, same folder name: ${found(other.text)}; ${background}`);
		});
	}
}

/** The real interface in a private tmux server. */
async function tui(h: Host) {
	await isolated(async root => {
		const env: Record<string, string> = { ...isolatedEnv(root, h.path), ...HOOKS, TERM: "xterm-256color", PROBE_LOG: join(root, "tui.log.jsonl"), PROBE_PORT_FILE: join(root, "tui.port") };
		const project = join(root, "project");
		for (const dir of [env.HOME, env.XDG_RUNTIME_DIR, env.TMPDIR, env.PI_CODING_AGENT_DIR, env.OMP_DAEMON_DIR, project]) await mkdir(dir, { recursive: true, mode: 0o700 });
		const provider = startFakeProvider();
		await Bun.write(
			join(env.PI_CODING_AGENT_DIR, "models.yml"),
			`providers:\n  fake:\n    baseUrl: ${provider.url}/v1\n    auth: none\n    api: openai-completions\n    models:\n      - id: fake-model\n        contextWindow: 128000\n        maxTokens: 4096\n`,
		);
		await Bun.write(
			join(env.PI_CODING_AGENT_DIR, "config.yml"),
			"modelRoles:\n  default: fake/fake-model\nstartup:\n  setupWizard: false\n  showSplash: false\n  checkUpdate: false\n",
		);
		const socket = join(root, "tmux.sock");
		const tmux = (...args: string[]) => {
			const { exitCode, stdout, stderr } = Bun.spawnSync(["tmux", "-S", socket, "-f", "/dev/null", ...args], { env });
			if (exitCode) throw new Error(`tmux ${args[0]}: ${stderr}`);
			return stdout.toString();
		};
		const screen = () => tmux("capture-pane", "-p", "-t", "omp").trimEnd();
		const press = async (...keys: string[]) => {
			tmux("send-keys", "-t", "omp", ...keys);
			await Bun.sleep(1200);
			return screen();
		};
		const ctl = async (op: string, body: object) =>
			(await fetch(`http://127.0.0.1:${await readFile(env.PROBE_PORT_FILE, "utf8")}/${op}`, { method: "POST", body: JSON.stringify(body) })).json();
		const alive = () => tmux("list-panes", "-t", "omp", "-F", "#{pane_dead}").trim() === "0";
		try {
			tmux("new-session", "-d", "-s", "omp", "-x", "140", "-y", "45", "-c", project, ...h.command, "--no-extensions", "--no-skills", "--no-rules", "--model", "fake/fake-model", "-e", h.extension);
			tmux("set-option", "-g", "remain-on-exit", "on");
			await until("TUI extension", () => (existsSync(env.PROBE_PORT_FILE) ? true : undefined));
			await Bun.sleep(2500);
			// The pane must carry the isolated environment, not the caller's or another tmux server's.
			const pane = await readFile(`/proc/${tmux("list-panes", "-t", "omp", "-F", "#{pane_pid}").trim()}/environ`, "utf8");
			const vars = Object.fromEntries(pane.split("\0").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
			const isolatedPane = ["HOME", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR", "OMP_DAEMON_DIR"].every(key => vars[key] === env[key]);
			h.record(h.target, "16a the pane is isolated", isolatedPane ? "PASS" : "FAIL", "HOME, runtime, agent and daemon directories are the temporary ones");
			if (!isolatedPane) return;
			await ctl("status", { body: "mesh work/web-app" });
			await ctl("register", { id: PEER, status: "parked", waitMembers: true });
			await ctl("register", { id: "bob@notes", status: "parked", waitMembers: true, noParent: true });
			await Bun.sleep(800);
			const home = screen();
			h.show("main screen", home);
			h.record(h.target, "16 ctx.ui.setStatus", home.includes("mesh work/web-app") ? "PASS" : "FAIL", "the plugin's status text is on screen");
			const hub = await press("M-a");
			h.show("Agent Hub", hub);
			h.record(h.target, "16b Agent Hub, parked refs", "OBSERVED", `parent Main: ${hub.includes(PEER) ? "listed" : "not listed"}; no parent: ${hub.includes("bob@notes") ? "listed" : "not listed"}`);
			const focus = await press("Enter");
			h.show("after Enter on the hub row", focus);
			await press("Escape");
			const back = await press("Escape");
			h.show("after Escape twice", back);
			h.record(h.target, "16c Enter on a remote row", alive() ? "PASS" : "FAIL", alive() ? "omp keeps running" : "omp EXITED");
			tmux("send-keys", "-t", "omp", "-l", "still there?");
			const answered = await press("Enter").then(() => until("reply", () => (screen().includes("ACK") ? true : undefined), 8000)).catch(() => false);
			h.record(h.target, "16d prompt afterwards", answered ? "PASS" : "FAIL", answered ? "the main session answers" : oneLine(screen()));
			const members = new Set(
				(existsSync(env.PROBE_LOG) ? await readFile(env.PROBE_LOG, "utf8") : "")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as LogEntry)
					.flatMap(e => (e.event === "member" && !e.provided ? [e.member] : [])),
			);
			h.record(h.target, "16e members the interface read and the stand-in lacks", "OBSERVED", [...members].join(", ") || "none");
		} finally {
			try {
				tmux("kill-server");
			} catch {
				// Already gone.
			}
			provider.stop();
		}
	});
}

export async function phase1(h: Host) {
	const steps: [string, () => Promise<void>][] = [
		[
			"hooks",
			() =>
				isolated(async root => {
					const omp = await start(h, root, "a", { ui: true, config: "extensionHandlers:\n  toolCallTimeoutMs: 1500\n" });
					try {
						await roster(h, omp);
						await remoteRoutes(h, omp);
						await gate(h, omp, root);
					} finally {
						await omp.close();
					}
				}),
		],
		["crossings", () => isolated(root => crossings(h, root))],
		["memory", () => memory(h)],
		["profiles", () => profiles(h)],
		["lifecycle", () => lifecycle(h)],
		["interface", () => tui(h)],
	];
	const only = process.argv.find(arg => arg.startsWith("--only="))?.slice("--only=".length);
	for (const [name, step] of steps) {
		if (only && only !== name) continue;
		try {
			await step();
		} catch (error) {
			h.record(h.target, `phase 1 ${name}`, "FAIL", String(error));
		}
	}
}
