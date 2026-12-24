import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, leftovers } from "../harness/omp";
import { OMP, PATH } from "./world";

test("the built folder installs with omp's own command, and /mesh is there afterwards", async () => {
	const root = await mkdtemp(join(tmpdir(), "mesh-install-"));
	try {
		const env = isolatedEnv(root, PATH);
		const project = join(root, "project");
		for (const dir of [env.HOME, env.XDG_RUNTIME_DIR, env.TMPDIR, env.PI_CODING_AGENT_DIR, env.OMP_DAEMON_DIR, project]) await mkdir(dir, { recursive: true, mode: 0o700 });
		// omp does not start without a model; this one is never asked.
		await Bun.write(join(env.PI_CODING_AGENT_DIR, "models.yml"), "providers:\n  fake:\n    baseUrl: http://127.0.0.1:9/v1\n    auth: none\n    api: openai-completions\n    models:\n      - id: fake-model\n        contextWindow: 128000\n        maxTokens: 4096\n");
		await Bun.write(join(env.PI_CODING_AGENT_DIR, "config.yml"), "modelRoles:\n  default: fake/fake-model\n");
		const plugin = join(root, "omp-mesh");
		await cp(join(import.meta.dir, "../../packages/plugin/dist"), plugin, { recursive: true });
		expect(await Bun.spawn([OMP, "plugin", "install", plugin], { env, cwd: project, stdout: "ignore", stderr: "inherit" }).exited).toBe(0);

		const omp = Bun.spawn([OMP, "--mode", "rpc", "--no-ui"], { env, cwd: project, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		omp.stdin.write(`${JSON.stringify({ id: "commands", type: "get_available_commands" })}\n`);
		omp.stdin.flush();
		let seen = "";
		const decoder = new TextDecoder();
		for await (const bytes of omp.stdout) {
			seen += decoder.decode(bytes, { stream: true });
			if (seen.split("\n").some(line => line.includes('"id":"commands"') && line.endsWith("}"))) break;
		}
		omp.kill(9);
		const answer = seen.split("\n").find(line => line.includes('"id":"commands"'));
		if (!answer) throw new Error(`omp ended without an answer: ${(await new Response(omp.stderr).text()).slice(-600)} ${seen.slice(-600)}`);
		expect(answer).toContain("Teammates' agents: who is here, what waits, connect, leave");
	} finally {
		for (const { pid } of await leftovers(root)) process.kill(pid, "SIGKILL");
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);
