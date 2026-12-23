// Run as a macro by `index.ts`: the console is bundled while the relay is loaded or compiled, so no built file is kept
// in the repository. Bun cannot call `Bun.build` from inside a macro, hence the command line.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface BuiltFile {
	name: string;
	body: string;
}

export function bundled(): BuiltFile[] {
	const out = mkdtempSync(join(tmpdir(), "omp-mesh-console-"));
	try {
		const client = join(import.meta.dir, "client");
		const result = Bun.spawnSync([process.execPath, "build", join(client, "main.tsx"), join(client, "boot.ts"), "--production", "--target=browser", "--outdir", out, "--entry-naming=[name]-[hash].[ext]"]);
		if (result.exitCode !== 0) throw new Error(`building the console failed:\n${result.stderr.toString()}`);
		const built = readdirSync(out).map(name => ({ name, body: readFileSync(join(out, name), "utf8") }));
		return [...built, { name: "index.html", body: readFileSync(join(client, "index.html"), "utf8") }, { name: "favicon.svg", body: readFileSync(join(client, "favicon.svg"), "utf8") }];
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}
