#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type AdminCommand, type AdminReply, type RelayStatus, statusOf } from "./admin";
import { ADMIN_SOCKET, startRelay } from "./server";
import { DB_FILE } from "./store/db";

const USAGE = `omp-mesh-relay <command> [--dir <data directory>]

  serve --host <host> --port <port> [--tls-cert <file> --tls-key <file>] [--behind-proxy]
  invite --member <name> [--url wss://host[:port]]
  project add <name> <remote…> [--hidden]
  project remove-remote <name> <remote>
  member add <name> --project <p>…
  member remove <name> [--project <p>…]
  status
  revoke <member> <device> [--keep-added]
      also revokes the devices that joined with a code from that one, unless --keep-added
  backup <file>

The data directory is --dir, else OMP_MESH_RELAY_DIR, else ~/.local/share/omp-mesh-relay.`;

class Usage extends Error {}

function command(words: string[], values: { member?: string; url?: string; hidden?: boolean; project?: string[]; "keep-added"?: boolean }): AdminCommand {
	const [first, second, third, ...rest] = words;
	const projects = values.project ?? [];
	if (first === "invite" && words.length === 1 && values.member) return { cmd: "invite", member: values.member, url: values.url };
	if (first === "project" && second === "add" && third && rest.length > 0) return { cmd: "project-add", name: third, remotes: rest, hidden: values.hidden === true };
	if (first === "project" && second === "remove-remote" && third && rest.length === 1) return { cmd: "project-remove-remote", name: third, remote: rest[0] };
	if (first === "member" && second === "add" && third && rest.length === 0 && projects.length > 0) return { cmd: "member-add", name: third, projects };
	if (first === "member" && second === "remove" && third && rest.length === 0) return { cmd: "member-remove", name: third, projects };
	if (first === "status" && words.length === 1) return { cmd: "status" };
	if (first === "revoke" && second && third && rest.length === 0) return { cmd: "revoke", member: second, device: third, keepAdded: values["keep-added"] === true };
	// The relay has its own working directory.
	if (first === "backup" && second && words.length === 2) return { cmd: "backup", file: resolve(second) };
	throw new Usage(USAGE);
}

async function ask(dir: string, request: AdminCommand): Promise<AdminReply> {
	const socket = join(dir, ADMIN_SOCKET);
	let response: Response;
	try {
		response = await fetch("http://relay/admin", { unix: socket, method: "POST", body: JSON.stringify(request) });
	} catch {
		if (request.cmd !== "status" || !existsSync(join(dir, DB_FILE))) throw new Error(`no relay is serving ${dir}; start it with \`serve\`, or name its directory with --dir`);
		const db = new Database(join(dir, DB_FILE), { readonly: true });
		try {
			return { ok: true, message: "the relay is not running", status: statusOf(db, Date.now()) };
		} finally {
			db.close();
		}
	}
	return (await response.json()) as AdminReply;
}

function describe(status: RelayStatus): string {
	const lines = ["members:"];
	for (const member of status.members) {
		const devices = member.devices.map(d => (d.revoked ? `${d.name} (revoked)` : d.name)).join(", ");
		lines.push(`  ${member.name}  projects: ${member.projects.join(", ") || "none"}  devices: ${devices || "none"}`);
	}
	lines.push("projects:");
	for (const project of status.projects) lines.push(`  ${project.name}${project.hidden ? " (hidden)" : ""}  ${project.remotes.join(" ")}`);
	lines.push(`open deliveries: ${status.open.length}`);
	for (const open of status.open) lines.push(`  ${open.id}  ${open.from} → ${open.to}  ${open.state}  ${open.age_s}s`);
	return lines.join("\n");
}

async function main(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			dir: { type: "string" },
			host: { type: "string" },
			port: { type: "string" },
			"tls-cert": { type: "string" },
			"tls-key": { type: "string" },
			"behind-proxy": { type: "boolean" },
			member: { type: "string" },
			url: { type: "string" },
			hidden: { type: "boolean" },
			"keep-added": { type: "boolean" },
			project: { type: "string", multiple: true },
		},
	});
	const dir = resolve(values.dir ?? process.env.OMP_MESH_RELAY_DIR ?? join(homedir(), ".local", "share", "omp-mesh-relay"));

	if (positionals[0] === "serve" && positionals.length === 1) {
		const port = Number(values.port);
		if (!values.host || !values.port || !Number.isInteger(port) || port < 0 || port > 65535) throw new Usage("serve needs --host and --port");
		const cert = values["tls-cert"];
		const key = values["tls-key"];
		if (!cert !== !key) throw new Usage("--tls-cert and --tls-key go together");
		const tls = cert && key ? { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") } : undefined;
		const relay = await startRelay({ dir, host: values.host, port, tls, behindProxy: values["behind-proxy"], log: line => console.log(line) });
		const stop = () => {
			relay.stop().then(
				() => process.exit(0),
				error => {
					console.error(error instanceof Error ? error.message : String(error));
					process.exit(1);
				},
			);
		};
		process.on("SIGTERM", stop);
		process.on("SIGINT", stop);
		return;
	}

	const reply = await ask(dir, command(positionals, values));
	if (!reply.ok) throw new Error(reply.error);
	if (reply.code) console.log(reply.code);
	if (reply.message) console.log(reply.message);
	if (reply.status) console.log(describe(reply.status));
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch(error => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
