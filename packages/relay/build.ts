/**
 * Compiles the relay into one binary (`dist/omp-mesh-relay`) with its version, git revision and target stamped in.
 * In a build without `.git` (such as a container build from a tarball), pass `OMP_MESH_VERSION` and `OMP_MESH_REVISION`.
 */
import { join } from "node:path";
import pkg from "./package.json";

const ROOT = join(import.meta.dir, "../..");

function gitRevision(): string {
	const fromEnv = process.env.OMP_MESH_REVISION?.trim();
	if (fromEnv && /^[0-9a-f]{7,40}$/i.test(fromEnv)) return fromEnv.slice(0, 12).toLowerCase();
	const result = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	const sha = result.exitCode === 0 ? result.stdout.toString().trim() : "";
	return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.toLowerCase() : "";
}

function buildVersion(): string {
	const fromEnv = process.env.OMP_MESH_VERSION?.trim().replace(/^v/, "");
	if (fromEnv && /^\d+\.\d+\.\d+$/.test(fromEnv)) return fromEnv;
	return pkg.version;
}

const version = buildVersion();
const revision = gitRevision();
const target = `${process.platform}-${process.arch}`;
const outfile = process.argv[2] ?? join(ROOT, "dist/omp-mesh-relay");

const cmd = [
	process.execPath,
	"build",
	join(import.meta.dir, "src/main.ts"),
	join(import.meta.dir, "src/backup-worker.ts"),
	join(import.meta.dir, "src/report-worker.ts"),
	"--compile",
	"--outfile",
	outfile,
	"--define",
	`OMP_MESH_RELAY_VERSION=${JSON.stringify(version)}`,
	"--define",
	`OMP_MESH_RELAY_REVISION=${JSON.stringify(revision)}`,
	"--define",
	`OMP_MESH_RELAY_TARGET=${JSON.stringify(target)}`,
	"--define",
	"OMP_MESH_RELAY_PACKAGED=true",
];

const built = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
if (built.exitCode !== 0) process.exit(built.exitCode || 1);
