#!/usr/bin/env bun
/**
 * Adding a colleague, tried out on one computer and without one: `bun run try:team`. Opens tmux with three panes: the omp
 * of Alice, who runs the relay and is connected, that of Bob, who has not joined yet, and the relay's command line.
 * The relay, the homes and the checkouts are made for this and deleted at the end, so nothing of the person's own omp or
 * relay is used or touched. No model account is needed: a stand-in repeats what omp-mesh told the agent.
 */
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { command, connected, OMP, PATH, PLUGIN, WEB_APP, World } from "./e2e/world";
import { type ChatMessage, textOf } from "./harness/fake-provider";
import { configureOmp, isolatedEnv } from "./harness/omp";

const GUIDE = `
 Adding a colleague, on a relay that exists only here. Nothing of your own omp is used.

   left   Alice's omp. She runs this relay and is connected.
   right  Bob's omp. He is a colleague and has not joined yet.
   here   the relay's command line. Click a pane to type in it.

 Add Bob:
   1  omp-mesh-relay member add bob --project web-app
   2  omp-mesh-relay invite --member bob              the code is copied, if your terminal allows it
   3  in Bob's omp:  /mesh connect <code> as laptop   and answer Yes
   4  in both omps:  /new  then  /mesh                each now lists the other's project address

 Then, for example:
   - Both on one issue: type  !git switch -c issue-12-form  in both omps. Within half a minute both get a notice,
     and each agent reads it with your next prompt.
   - A message: in Bob's omp, type  agent://alice@web-app How is the form going?
     In Alice's, reply with  agent://bob@web-app The form is ready.  The stand-in never replies on its own.
   - Bob is away: type  /exit  in his omp, then  /mesh  in Alice's.
   - The console: omp-mesh-relay console alice  prints a link for one minute. Its page People adds somebody, too.
   - Access ends: omp-mesh-relay member remove bob --project web-app

 The agents have no real model. A stand-in repeats what omp-mesh told them.
 "guide" shows this again. "exit" ends everything and deletes it.
`;

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A line omp-mesh put before the agent, as against what the person typed. */
const OURS = /^Teammates' agents, over omp-mesh|^omp-mesh: |works on issue \d+ of |^\[omp-mesh\] |^> /;

/** The stand-in's turn, from all that came since its last one: it writes where it is asked to, and repeats what it was told. */
function turn(messages: ChatMessage[], able: boolean): { say: string } | { path: string; content: string } {
	const since = messages.slice(messages.findLastIndex(({ role, tool_calls }) => role === "assistant" && !tool_calls?.length) + 1);
	const said = since.filter(({ role }) => role === "user" || role === "developer").flatMap(({ content }) => textOf(content).split("\n"));
	// A title, or what the person might type next: omp does without either.
	if (!able || said.some(line => line.startsWith("<composer-prediction>"))) return { say: "" };
	const result = since.findLast(({ role }) => role === "tool");
	// Only a typed address starts a send, never quoted text or the reply instructions on an incoming message.
	const [, to, what] = said.flatMap(line => /^(?:ask )?agent:\/\/([\w-]+@[\w.-]+)[\s,:]*(.*)/.exec(line) ?? []);
	if (to && !result) return { path: `agent://${to}`, content: what || "What are you working on?" };
	const told = [...new Set(said.filter(line => OURS.test(line)))];
	const parts = [...(told.length > 0 ? [`omp-mesh told me: ${told.join(" ")}`] : []), ...(result ? [`The tool answered: ${textOf(result.content)}`] : [])];
	return { say: parts.join("\n\n") || "I am only a stand-in for a model. omp-mesh told me nothing new." };
}

function standIn(): { url: string; stop: () => void } {
	let calls = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return Response.json({ data: [{ id: "fake-model" }] });
			const { messages, tools } = (await request.json()) as { messages: ChatMessage[]; tools?: { function?: { name?: string } }[] };
			const next = turn(messages, tools?.some(tool => tool.function?.name === "write") ?? false);
			const delta =
				"say" in next
					? { role: "assistant", content: next.say }
					: { role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name: "write", arguments: JSON.stringify({ ...next, i: "Writing to a colleague's agent" }) } }] };
			const chunk = (choice: object, extra: object = {}) =>
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "fake-model", choices: [{ index: 0, finish_reason: null, ...choice }], ...extra })}\n\n`;
			const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
			return new Response(`${chunk({ delta })}${chunk({ delta: {}, finish_reason: "say" in next ? "stop" : "tool_calls" }, { usage })}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("try:team opens panes to type in, so run it in a terminal");
if (!Bun.which("tmux")) throw new Error("try:team needs tmux");
if (!Bun.which(OMP)) throw new Error("try:team needs omp 19.8 or later; OMP_BIN names one that is not on the PATH");

const world = await World.create({ here: true });
/**
 * A tmux of its own, apart from the person's, and in a home of its own with every shell in it. In theirs, what is typed
 * here would go into their history, and an omp started here would be their real one.
 */
const socket = join(world.root, "tmux");
const shell = isolatedEnv(join(world.root, "shell"), `${join(world.root, "bin")}:${PATH}`);
const tmux = (...args: string[]): void => {
	const { exitCode, stderr } = Bun.spawnSync(["tmux", "-S", socket, ...args], { env: shell });
	if (exitCode !== 0) throw new Error(`tmux ${args[0]}: ${stderr}`);
};
const models: { stop: () => void }[] = [];
let ending: Promise<void> | undefined;
/** A closed terminal ends tmux and sends a signal: whichever comes second waits for the first. */
const end = (): Promise<void> =>
	(ending ??= (async () => {
		Bun.spawnSync(["tmux", "-S", socket, "kill-server"], { stderr: "ignore" });
		for (const model of models) model.stop();
		await world.close();
	})());
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void end().then(() => process.exit(1)));

try {
	console.log("Setting up a relay, Alice and Bob …");
	const relay = await world.relay();
	await relay.admin("project", "add", "web-app", WEB_APP);
	await relay.admin("member", "add", "alice", "--project", "web-app");

	const script = async (name: string, lines: string): Promise<string> => {
		const file = join(world.root, name);
		await Bun.write(file, `#!/bin/sh\n${lines}\n`);
		await chmod(file, 0o755);
		return file;
	};
	/** A person's omp, in a home of its own. When it ends, it waits to be opened again, like a machine that is off. */
	const person = async (who: string): Promise<string> => {
		const root = join(world.root, who);
		const env = isolatedEnv(root, PATH);
		const model = standIn();
		models.push(model);
		await configureOmp(env.PI_CODING_AGENT_DIR!, model.url, "startup:\n  setupWizard: false\n  checkUpdate: false\n");
		const vars = Object.entries(env).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
		return script(`${who}.sh`, `cd ${quote(join(root, "code/web-app"))}
while :; do
	env -i ${vars} TERM="$TERM" COLORTERM=truecolor ${quote(OMP)} --no-extensions -e ${quote(PLUGIN)} --no-skills --no-rules
	printf '\\n This omp has ended, as if the machine were off. Enter opens it again. '
	read -r _ || exit
done`);
	};

	// Joining asks a question, so it takes an omp that can answer it. Alice's own opens afterwards and is connected.
	const joining = await world.omp("alice", await world.checkout("alice", "web-app", WEB_APP));
	await command(joining, `/mesh connect ${await relay.invite("alice")} as desk`);
	await connected(joining);
	await joining.close();
	await world.checkout("bob", "web-app", WEB_APP);
	const [alice, bob] = [await person("alice"), await person("bob")];

	for (const dir of [shell.HOME!, shell.TMPDIR!]) await mkdir(dir, { recursive: true });
	const cli = `${quote(process.execPath)} ${quote(join(import.meta.dir, "../packages/relay/src/main.ts"))}`;
	await Bun.write(join(world.root, "guide"), GUIDE);
	// Ahead of an installed one in the PATH, so that nothing typed here reaches a real relay.
	await script("bin/omp-mesh-relay", `out=$(${cli} "$@" --dir ${quote(relay.dir)})
status=$?
[ -z "$out" ] || printf '%s\\n' "$out"
code=$(printf '%s' "$out" | sed -n 's/.*\\(ompm1:[^ ]*\\).*/\\1/p')
[ -z "$code" ] || tmux set-buffer -w "$code"
exit $status`);
	await Bun.write(join(world.root, "bashrc"), `PS1='relay $ '\nguide() { cat ${quote(join(world.root, "guide"))}; }\nguide\n`);
	const line = await script("relay.sh", `cd ${quote(relay.dir)}\nbash --noprofile --rcfile ${quote(join(world.root, "bashrc"))} -i\ntmux kill-server`);

	const settings = join(world.root, "tmux.conf");
	await Bun.write(
		settings,
		`set -g default-shell /bin/sh
set -g update-environment ""
set -g mouse on
set -g set-clipboard on
set -g default-terminal tmux-256color
set -ga terminal-features ",*:RGB:clipboard"
set -g escape-time 10
set -g focus-events on
set -g status off
set -g pane-border-status top
set -g pane-border-format " #{@who} "
# So that a double click takes a whole code.
set -g word-separators " "
`,
	);
	const { columns = 160, rows = 48 } = process.stdout;
	tmux("-f", settings, "new-session", "-d", "-x", String(columns), "-y", String(rows), alice);
	tmux("set", "-p", "@who", "Alice's omp");
	tmux("split-window", "-h", bob);
	tmux("set", "-p", "@who", "Bob's omp");
	tmux("split-window", "-f", "-v", "-l", String(Math.min(30, Math.floor(rows * 0.55))), line);
	tmux("set", "-p", "@who", "The relay's command line");
	// Inside another tmux it would refuse to open.
	await Bun.spawn(["tmux", "-S", socket, "attach"], { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, TMUX: "" } }).exited;
} finally {
	await end();
}
console.log("Ended. The relay, both homes and both checkouts are deleted.");
process.exit(0);
