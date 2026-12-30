/**
 * A relay and several machines: each has its own home, omp directories and omp daemon. They are all this one, unless
 * MESH_LAPTOP names an ssh destination: then the machine called "laptop" is really there, running the omp at
 * MESH_LAPTOP_OMP, and reaches the relay through the ssh connection.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Relay, startRelay } from "../../packages/relay/src/server";
import { textOf } from "../harness/fake-provider";
import { type Frame, leftovers, type Omp, type StartOptions, startOmp, unanswered, until, witnesses } from "../harness/omp";
import { ago, type Seen, seenBy, short, timeline } from "../harness/report";
import { SshHost } from "../harness/ssh";

const LAPTOP = process.env.MESH_LAPTOP;
const LAPTOP_OMP = process.env.MESH_LAPTOP_OMP ?? "omp";
const LAPTOP_PATH = "/usr/local/bin:/usr/bin:/bin";

const REPO = join(import.meta.dir, "../..");
export const PLUGIN = join(REPO, "packages/plugin/dist/index.js");
/** `bun test` puts `node_modules/.bin` first, which would hide the installed omp. */
export const PATH = (process.env.PATH ?? "").split(":").filter(dir => !dir.includes("node_modules")).join(":");
/** The compiled omp, as people have it. The npm bundle in node_modules gave no answer for seconds at a time after a fresh start (#93). */
export const OMP = process.env.OMP_BIN ?? Bun.which("omp", { PATH }) ?? "omp";

export const WEB_APP = "git@github.com:acme/web-app.git";
/** A repository of somebody else that is not public. */
const CLIENT = "github.com/other/client";

export class RelayHost {
	readonly dir: string;
	/** Added to the relay's clock. */
	ahead = 0;
	readonly log: Seen[] = [];
	#relay: Relay | undefined;
	#port = 0;

	get port(): number {
		return this.#port;
	}

	constructor(dir: string) {
		this.dir = dir;
	}

	async start(): Promise<void> {
		const log = (line: string) => void this.log.push({ at: Date.now(), who: "relay", what: short(line) });
		this.#relay = await startRelay({ dir: this.dir, host: "127.0.0.1", port: this.#port, now: () => Date.now() + this.ahead, log });
		this.#port = Number(new URL(this.#relay.url).port);
	}
	async stop(): Promise<void> {
		await this.#relay?.stop();
		this.#relay = undefined;
	}
	tick(): void {
		this.#relay?.tick();
	}
	/** The newest messages it has, and what became of each. */
	mail(now = Date.now()): string[] {
		const db = new Database(join(this.dir, "relay.db"), { readonly: true });
		try {
			return db
				.query<{ at: number; sender: string; to: string; kind: string; body: string; state: string; reason: string | null; attempt: number }, []>(
					`SELECT e.accepted_at AS at, e.from_address AS sender, e.to_text AS "to", e.kind, e.body, d.state, d.reason, d.attempt
					 FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id ORDER BY e.rowid DESC LIMIT 12`,
				)
				.all()
				.reverse()
				.map(({ at, sender, to, kind, body, state, reason, attempt }) => `${ago(at - this.ahead, now)}  ${sender} → ${to}  ${kind}  ${state}${reason ? ` (${reason})` : ""}, attempt ${attempt}: ${short(body, 80)}`);
		} finally {
			db.close();
		}
	}
	/** The administrator's command line, as a person would use it on the relay's machine. */
	async admin(...args: string[]): Promise<string> {
		const proc = Bun.spawn([process.execPath, join(REPO, "packages/relay/src/main.ts"), ...args, "--dir", this.dir], { stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`relay ${args.join(" ")}: ${err || out}`);
		return out;
	}
	async invite(member: string): Promise<string> {
		const code = /ompm1:\S+/.exec(await this.admin("invite", "--member", member))?.[0];
		if (!code) throw new Error("no code");
		return code;
	}
}

export class World {
	readonly root: string;
	readonly #omps: Omp[] = [];
	readonly #machines = new WeakMap<Omp, string>();
	readonly #relays: RelayHost[] = [];
	#started = 0;
	/** The other machine, when there is one. */
	readonly laptop: SshHost | undefined;

	private constructor(root: string, laptop?: SshHost) {
		this.root = root;
		this.laptop = laptop;
		witnesses.add(this.#seen);
	}
	readonly #seen = (): string => {
		const now = Date.now();
		const mail = (relay: RelayHost): string[] => {
			try {
				return relay.mail(now);
			} catch (error) {
				// Its database may be gone. What the others have, and the timeline, count all the same.
				return [`nothing to read in ${relay.dir}: ${error instanceof Error ? error.message : error}`];
			}
		};
		const machine = (omp: Omp) => this.#machines.get(omp) ?? "omp";
		const seen = this.#omps.flatMap(omp => seenBy(omp, `${machine(omp)} (${omp.pid})`, join(this.root, machine(omp), "home/.omp/logs")));
		return [
			"What the relay has:",
			...this.#relays.flatMap(mail),
			"What each side has seen:",
			...timeline([...seen, ...this.#relays.flatMap(relay => relay.log)], now),
		].join("\n");
	};
	/** `here`: on this machine even when MESH_LAPTOP is set, for tests that read what an omp writes beside itself. */
	static async create({ here = false } = {}): Promise<World> {
		const root = await mkdtemp(join(tmpdir(), "mesh-e2e-"));
		if (!LAPTOP || here) return new World(root);
		const laptop = await SshHost.connect(LAPTOP, root);
		await laptop.mkdir([root]);
		await laptop.write(join(root, "plugin.js"), await readFile(PLUGIN, "utf8"));
		return new World(root, laptop);
	}

	#host(machine: string): SshHost | undefined {
		return machine === "laptop" ? this.laptop : undefined;
	}

	async exists(machine: string, file: string): Promise<boolean> {
		const host = this.#host(machine);
		return host ? (await host.sh(`[ -e '${file}' ] && echo yes || echo no`)).trim() === "yes" : existsSync(file);
	}

	async relay(name = "relay"): Promise<RelayHost> {
		const relay = new RelayHost(join(this.root, name));
		await relay.start();
		await this.laptop?.forward(relay.port);
		this.#relays.push(relay);
		return relay;
	}

	/** A checkout on one machine. */
	async checkout(machine: string, name: string, remote?: string, branch = "main"): Promise<string> {
		const dir = join(this.root, machine, "code", name);
		const host = this.#host(machine);
		if (host) {
			await host.mkdir([dir]);
			await host.sh(`set -e; cd '${dir}'; export HOME='${dir}' GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null; git init -q -b '${branch}'; ${remote ? `git remote add origin '${remote}'` : ""}`);
			await host.write(join(dir, "README.md"), `${name} on ${machine}\n`);
			return dir;
		}
		await mkdir(dir, { recursive: true });
		const git = (...args: string[]) => {
			const { exitCode, stderr } = Bun.spawnSync(["git", ...args], { cwd: dir, env: { PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
			if (exitCode) throw new Error(`git ${args.join(" ")}: ${stderr}`);
		};
		git("init", "-q", "-b", branch);
		if (remote) git("remote", "add", "origin", remote);
		await Bun.write(join(dir, "README.md"), `${name} on ${machine}\n`);
		return dir;
	}

	async omp(machine: string, project: string, options: StartOptions = {}): Promise<Omp> {
		const root = join(this.root, machine);
		const host = this.#host(machine);
		const name = `omp${++this.#started}`;
		const all: StartOptions = { project, ui: true, control: false, host, ...options };
		// The network is cut here, and what could not be asked is nobody's: this is what GitHub answers about the one that is.
		const asked = join(root, "agent/omp-mesh/public.json");
		const answers = JSON.stringify({ [CLIENT]: { public: false, at: Date.now() - 1000 } });
		await host?.mkdir([dirname(asked)]);
		await (host ? host.write(asked, answers) : Bun.write(asked, answers));
		await mkdir(root, { recursive: true });
		const omp = host
			? await startOmp([LAPTOP_OMP], root, name, LAPTOP_PATH, join(this.root, "plugin.js"), undefined, undefined, all)
			: await startOmp([OMP], root, name, PATH, PLUGIN, undefined, undefined, all);
		this.#omps.push(omp);
		this.#machines.set(omp, machine);
		return omp;
	}

	/** After each test: when its own limit struck while it waited, says for what, and what each side had seen. */
	tell(): void {
		const report = unanswered();
		if (report) console.error(report);
	}

	/** Ends what a test started. An SSH server allows about ten sessions on one connection. */
	async clear(): Promise<void> {
		this.tell();
		for (const omp of this.#omps.splice(0)) await omp.kill().catch(() => {});
		for (const relay of this.#relays.splice(0)) await relay.stop();
	}

	async close(): Promise<void> {
		await this.clear();
		witnesses.delete(this.#seen);
		await this.laptop?.clean(this.root);
		await this.laptop?.close();
		for (const { pid } of await leftovers(this.root)) process.kill(pid, "SIGKILL");
		await rm(this.root, { recursive: true, force: true });
	}
}

/** Two machines of one person on a relay of their own: fresh limits, and nothing left over from another test. */
export async function pair(world: World, project: string, laptopOptions: StartOptions = {}) {
	const relay = await world.relay(project);
	const remote = `git@github.com:acme/${project}.git`;
	await relay.admin("project", "add", project, remote);
	await relay.admin("member", "add", "alice", "--project", project);
	const desktop = await world.omp("desktop", await world.checkout("desktop", project, remote));
	await command(desktop, `/mesh connect ${await relay.invite("alice")}`);
	const desk = await connected(desktop);
	// The second machine joins with a code made by the first, which is what makes the two trust each other.
	const code = /ompm1:\S+/.exec(await command(desktop, "/mesh connect"))?.[0];
	const laptop = await world.omp("laptop", await world.checkout("laptop", project, remote), laptopOptions);
	await command(laptop, `/mesh connect ${code}`);
	const lap = await connected(laptop);
	await until("both see each other", async () => ((await command(desktop, "/mesh")).includes(lap) && (await command(laptop, "/mesh")).includes(desk) ? true : undefined));
	return { relay, desktop, laptop, desk, lap };
}

/** Runs a slash command, answers its dialogs with `yes`, and returns what it told the person. */
export async function command(omp: Omp, text: string, yes = true): Promise<string> {
	const frames = await runCommand(omp, text, yes);
	return frames.filter(frame => frame.type === "extension_ui_request" && frame.method === "notify").map(frame => String(frame.message)).join("\n");
}

/** Choose by visible label (prefix for dynamic rows), returning the last menu, including its preview. */
export async function inbox(omp: Omp, ...choices: string[]): Promise<Frame> {
	let step = 0;
	let menu: Frame | undefined;
	const frames = await runCommand(omp, "/mesh inbox", true, frame => {
		menu = frame;
		const choice = choices[step++];
		const options = frame.options as string[];
		const value = choice && options.find(label => label.startsWith(choice));
		if (!value) throw new Error(`Expected ${choice} in ${JSON.stringify(frame)}`);
		return value;
	});
	if (!menu || step !== choices.length) throw new Error(`Incomplete inbox interaction: ${JSON.stringify(frames)}`);
	return menu;
}

async function runCommand(omp: Omp, text: string, yes: boolean, select?: (frame: Frame) => string): Promise<Frame[]> {
	const mark = omp.frames.length;
	const id = `cmd-${crypto.randomUUID()}`;
	let at = mark;
	omp.send({ id, type: "prompt", message: text });
	// Not the first notice: one that nobody asked for would pass for the answer, and every later answer would be off by one.
	const end = await until(
		`${text.slice(0, 20)} to end`,
		() => {
			for (; at < omp.frames.length; at++) {
				const frame = omp.frames[at];
				if (frame.type === "extension_ui_request" && frame.method === "confirm") omp.send({ type: "extension_ui_response", id: frame.id, confirmed: yes });
				if (select && frame.type === "extension_ui_request" && frame.method === "select") omp.send({ type: "extension_ui_response", id: frame.id, value: select(frame) });
				if (frame.type === "prompt_result" && frame.id === id) return at;
			}
			return undefined;
		},
		15_000,
	);
	return omp.frames.slice(mark, end);
}

/** Waits until `/mesh` reports a connection and returns the conversation's address. */
export async function connected(omp: Omp): Promise<string> {
	let said = "";
	const address = async () => {
		said = await command(omp, "/mesh");
		return /connected as (\S+@\S+\.\d+)/.exec(said)?.[1];
	};
	return until("a connection", address, 20_000).catch(error => {
		throw new Error(`/mesh said: ${said || "nothing"}\n${error.message}`);
	});
}

/** Every message of every model request since `from`, as one text. */
export function heard(omp: Pick<Omp, "requests">, from = 0): string {
	return omp.requests
		.slice(from)
		.flatMap(request => request.messages.map(message => textOf(message.content)))
		.join("\n");
}

/** How often omp put a peer message holding `marker` before the model, by distinct message. */
export function peerMessages(omp: Omp, marker: string): number {
	const newest = omp.requests.at(-1)?.messages ?? [];
	return newest.filter(message => textOf(message.content).includes(marker) && textOf(message.content).includes("<irc>")).length;
}

/** What the asking model reads as the result of its `write`. */
export const write = (omp: Omp, to: string, content: string) => omp.tool("write", { path: `agent://${to}`, content });

/** The model requests since `from` that hold `marker`, split by whether tools were on offer. */
export function reading(omp: Omp, from: number, marker: string) {
	const requests = omp.requests.slice(from).filter(request => JSON.stringify(request.messages).includes(marker));
	return { withTools: requests.filter(request => (request.tools ?? []).length > 0), without: requests.filter(request => (request.tools ?? []).length === 0) };
}

export const header = "[omp-mesh] From an agent on your own machine";

/** The person of this machine sets a limit of `runs` an hour, and opens omp there again in the same checkout. */
export async function limited(world: World, machine: "desktop" | "laptop", omp: Omp, project: string, runs: number): Promise<{ omp: Omp; address: string }> {
	await omp.close();
	const relays = join(world.root, machine, "agent/omp-mesh/relays");
	for (const key of await readdir(relays)) {
		const file = join(relays, key, "relay.json");
		await Bun.write(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), maxRunsPerHour: runs }));
	}
	const again = await world.omp(machine, join(world.root, machine, "code", project));
	return { omp: again, address: await connected(again) };
}

/** Waits until `omp` lists the conversation `address`. */
export const lists = (omp: Omp, address: string) => until(`${address} is listed`, async () => ((await command(omp, "/mesh")).includes(`    ${address}`) ? true : undefined));
