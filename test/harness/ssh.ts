/** Another machine reached over SSH. Ports of this one appear on its loopback, so nothing listens on the network. */
import { join } from "node:path";

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

export class SshHost {
	readonly #target: string;
	readonly #control: string;
	readonly #forwarded = new Set<number>();

	private constructor(target: string, control: string) {
		this.#target = target;
		this.#control = control;
	}

	/** `dir` holds the socket of the one connection everything shares: firewalls limit how often one may connect. */
	static async connect(target: string, dir: string): Promise<SshHost> {
		const host = new SshHost(target, join(dir, "ssh.sock"));
		// Each test file connects anew, and a firewall may refuse the sixth in half a minute.
		for (let tries = 0; tries < 4; tries++) {
			if (tries > 0) await Bun.sleep(12_000);
			const proc = Bun.spawn(["ssh", "-M", "-N", "-f", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-S", host.#control, target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			if ((await proc.exited) === 0) return host;
		}
		throw new Error(`cannot reach ${target} over ssh`);
	}

	async sh(script: string): Promise<string> {
		const proc = Bun.spawn(["ssh", "-S", this.#control, this.#target, "bash -s"], { stdin: new Blob([script]), stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`on the other machine: ${err || out || `exit ${code}`}`);
		return out;
	}

	mkdir(dirs: string[]): Promise<string> {
		return this.sh(`umask 077; mkdir -p ${dirs.map(quote).join(" ")}`);
	}

	write(file: string, text: string): Promise<string> {
		return this.sh(`umask 077; base64 -d > ${quote(file)} <<'END'\n${Buffer.from(text).toString("base64")}\nEND`);
	}

	/** Makes a loopback port of this machine answer on the other one's loopback, under the same number. */
	async forward(port: number): Promise<void> {
		if (this.#forwarded.has(port)) return;
		const proc = Bun.spawn(["ssh", "-S", this.#control, "-O", "forward", "-R", `127.0.0.1:${port}:127.0.0.1:${port}`, this.#target], { stdout: "ignore", stderr: "pipe" });
		if ((await proc.exited) !== 0) throw new Error(`ssh forward ${port}: ${await new Response(proc.stderr).text()}`);
		this.#forwarded.add(port);
	}

	/** The local command that runs `command` there with exactly this environment; its process id goes to `pidFile`. */
	argv(command: string[], cwd: string, env: Record<string, string>, pidFile: string): string[] {
		const vars = Object.entries(env).map(([key, value]) => quote(`${key}=${value}`));
		return ["ssh", "-S", this.#control, this.#target, `cd ${quote(cwd)} && echo $$ > ${quote(pidFile)} && exec env -i ${vars.join(" ")} ${command.map(quote).join(" ")}`];
	}

	/** Ends every process whose environment names `root`: only ones started for it. */
	async clean(root: string): Promise<void> {
		await this.sh(`for e in /proc/[0-9]*/environ; do p=\${e#/proc/}; p=\${p%/environ}; [ "$p" != "$$" ] && grep -qsF ${quote(root)} "$e" 2>/dev/null && kill -9 "$p" 2>/dev/null; done; rm -rf ${quote(root)}; true`);
	}

	async close(): Promise<void> {
		await Bun.spawn(["ssh", "-S", this.#control, "-O", "exit", this.#target], { stdout: "ignore", stderr: "ignore" }).exited;
	}
}
