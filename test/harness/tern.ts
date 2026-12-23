/**
 * omp's native interface in a headless Tern (`tern serve`) of the caller's own. Tern's home, XDG directories,
 * configuration and daemon socket are all under `root`, and its environment is built from nothing, so that no `TERN_*`
 * variable of the caller can make it, or anything in its panes, attach to the user's Tern.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startFakeProvider } from "./fake-provider";
import { configureOmp, isolatedEnv, until } from "./omp";

export const findTern = (path: string) => process.env.TERN_BIN ?? Bun.which("tern", { PATH: path }) ?? undefined;

interface Element {
	text?: string;
	children?: Element[];
}

function textsOf(elements: Element[]): string[] {
	return elements.flatMap(element => [...(element.text ? [element.text] : []), ...textsOf(element.children ?? [])]);
}

export type NativeOmp = Awaited<ReturnType<typeof startNativeOmp>>;

/** omp, not in RPC mode, in the one pane of a new Tern. `env` is the omp's own; `machine` is where it keeps its files. */
export async function startNativeOmp({ tern, omp, machine, project, extension, env, args = [] }: { tern: string; omp: string; machine: string; project: string; extension: string; env: Record<string, string>; args?: string[] }) {
	const dir = join(machine, "tern");
	const ternEnv: Record<string, string> = {
		...isolatedEnv(dir, env.PATH),
		SHELL: "/bin/bash",
		TERN_CONFIG_DIR: join(dir, "config"),
		TERN_DAEMON_SOCKET: join(dir, "daemon.sock"),
		STENCIL_LOG_DIR: join(dir, "logs"),
	};
	for (const needed of [ternEnv.HOME, ternEnv.XDG_RUNTIME_DIR, ternEnv.TMPDIR, ternEnv.TERN_CONFIG_DIR]) await mkdir(needed, { recursive: true, mode: 0o700 });

	const provider = startFakeProvider();
	// The wizard of a first start would stand in front of the composer.
	await configureOmp(env.PI_CODING_AGENT_DIR, provider.url, "setupVersion: 999\n");
	const exit = join(dir, "omp.exit");
	const stderr = join(dir, "omp.stderr");
	const launch = join(dir, "launch.sh");
	await Bun.write(
		launch,
		[
			"#!/bin/sh",
			...Object.entries(env).map(([name, value]) => `export ${name}='${value}'`),
			`cd '${project}'`,
			`'${omp}' --auto-approve --no-extensions --no-skills --no-rules --model fake/fake-model -e '${extension}' ${args.map(arg => `'${arg}'`).join(" ")} 2>'${stderr}'`,
			`echo $? >'${exit}'`,
			"",
		].join("\n"),
	);
	await chmod(launch, 0o700);

	const control = join(dir, "control.sock");
	const log = join(dir, "serve.log");
	const serve = Bun.spawn([tern, "serve", "--control", control, "--out", join(dir, "shots")], { env: ternEnv, cwd: dir, stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(log) });
	/** One control or scenario command; its reply. */
	const ctl = async (...command: string[]) => {
		const proc = Bun.spawn([tern, "ctl", "--control", control, ...command], { env: ternEnv, cwd: dir, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`tern ctl ${command.join(" ")}: ${err || out}`);
		return out;
	};
	const quit = async () => {
		await ctl("quit").catch(() => {});
		const hung = setTimeout(() => serve.kill(9), 10_000);
		await serve.exited;
		clearTimeout(hung);
		provider.stop();
	};
	try {
		await until("tern's control socket", async () => {
			if (serve.exitCode !== null) throw new Error(`tern serve exited ${serve.exitCode}: ${await readFile(log, "utf8")}`);
			return existsSync(control) ? true : undefined;
		});
		await ctl("ready");
		await ctl("run", launch);
	} catch (error) {
		await quit();
		throw error;
	}

	const native = {
		requests: provider.requests,
		quit,
		/** Throws what omp died of, if it did. */
		async alive(): Promise<void> {
			if (existsSync(exit)) throw new Error(`omp ended with ${(await readFile(exit, "utf8")).trim()}: ${(await readFile(stderr, "utf8")).slice(-2000)}`);
		},
		/** The text of every element the window shows. */
		async texts(): Promise<string[]> {
			const reply: { tree: Element[] } = JSON.parse(await ctl("tree"));
			return textsOf(reply.tree);
		},
		/** Waits until the window shows `text` somewhere. */
		async shows(text: string | RegExp): Promise<string[]> {
			return until(`the window to show ${text}`, async () => {
				await native.alive();
				const shown = await native.texts();
				return shown.some(one => (typeof text === "string" ? one.includes(text) : text.test(one))) ? shown : undefined;
			});
		},
		/** What a person does: types into the composer and presses Enter. */
		async submit(prompt: string): Promise<void> {
			await ctl("type", JSON.stringify(prompt));
			await ctl("key", "Enter");
		},
		ctl,
	};
	return native;
}
