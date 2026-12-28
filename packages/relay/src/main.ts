#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type AdminCommand, type AdminReply, auditOf, type RelayStatus, statusOf } from "./admin";
import { formatVersion } from "./build-info";
import { ADMIN_SOCKET, claimSocket, startRelay } from "./server";
import { fileReason, restoreBackup } from "./store/backup";
import { DB_FILE } from "./store/db";

interface Spec {
	/** Arguments and options, as usage shows them after the command's name. */
	takes: string;
	about: string;
	options: readonly string[];
	/** Least and most words after the name. */
	words: readonly [least: number, most: number];
}

const COMMANDS: Record<string, Spec> = {
	serve: {
		takes: "--host <host> --port <port> [--tls-cert <file> --tls-key <file>] [--behind-proxy] [--public-url https://host[:port]] [--time-zone <zone>] [--github-url <url>] [--no-update-check] [--update-url <url>]",
		about: "run the relay; without TLS or a proxy that ends it, only on a loopback address. --public-url is where browsers and machines reach it. --time-zone names the days of the numbers, chosen at the first start, else this machine's. --github-url is a GitHub Enterprise Server. --no-update-check turns off checks for newer releases",
		options: ["host", "port", "tls-cert", "tls-key", "behind-proxy", "public-url", "time-zone", "github-url", "no-update-check", "update-url"],
		words: [0, 0],
	},
	console: {
		takes: "[<name>]",
		about: "print a link that opens the console as an owner, once, within a minute; on a relay without an owner, <name> becomes the first",
		options: [],
		words: [0, 1],
	},
	invite: {
		takes: "--member <name> [--url wss://host[:port]] | --github <login> [--project <p>…] [--team <t>…] [--ends YYYY-MM-DD]",
		about: "print a code that joins one machine of a member to the relay (once, for ten minutes), or invite a GitHub account to sign in",
		options: ["member", "url", "github", "project", "team", "ends"],
		words: [0, 0],
	},
	"project add": {
		takes: "<name> <remote…> [--hidden | --open]",
		about: "create a project, or add repositories to one; a new one is listed only to those on it, unless --open or the relay's settings say otherwise",
		options: ["hidden", "open"],
		words: [2, Number.POSITIVE_INFINITY],
	},
	"project remove-remote": { takes: "<name> <remote>", about: "take one repository off a project", options: [], words: [2, 2] },
	"project remove": { takes: "<name>", about: "delete a project and the messages sent for it", options: [], words: [1, 1] },
	"project hide": { takes: "<name>", about: "list a project only to those on it", options: [], words: [1, 1] },
	"project show": { takes: "<name>", about: "list a project to everyone on the relay again", options: [], words: [1, 1] },
	"project list": { takes: "", about: "the projects and their repositories", options: [], words: [0, 0] },
	"member add": {
		takes: "<name> [--project <p>…]",
		about: "create a member without granting project access, or grant direct access with one --project per project; without --project, an existing member is unchanged",
		options: ["project"],
		words: [1, 1],
	},
	"member remove": {
		takes: "<name> [--project <p>…]",
		about: "take a member off projects; without --project, remove them and their devices",
		options: ["project"],
		words: [1, 1],
	},
	"member restore": { takes: "<name>", about: "bring a removed member back, with no project and no device", options: [], words: [1, 1] },
	"member role": { takes: "<name> <owner|admin|member>", about: "say what a member may manage", options: [], words: [2, 2] },
	"member suspend": { takes: "<name>", about: "put a member out, with their devices kept, until `member resume`", options: [], words: [1, 1] },
	"member resume": { takes: "<name>", about: "lift a suspension; their devices come back by themselves", options: [], words: [1, 1] },
	"member list": { takes: "", about: "the members, their projects, devices and who is online", options: [], words: [0, 0] },
	"team add": {
		takes: "<name> [--member <m>…] [--project <p>…]",
		about: "create a team, or add members and projects to one. Team names are 1–24 characters: a-z, 0-9 and hyphens, starting and ending with a letter or digit. For team-only access: `member add bob`, then `team add code-review --member bob --project web-app`",
		options: ["member", "project"],
		words: [1, 1],
	},
	"team remove": {
		takes: "<name> [--member <m>…] [--project <p>…]",
		about: "take members or projects off a team; without either, delete the team",
		options: ["member", "project"],
		words: [1, 1],
	},
	"team list": { takes: "", about: "the teams, their members and projects", options: [], words: [0, 0] },
	status: { takes: "", about: "members, who is online, projects, teams and messages under way", options: [], words: [0, 0] },
	audit: { takes: "", about: "what was done and by whom: the latest 200 entries", options: [], words: [0, 0] },
	revoke: {
		takes: "<member> <device> [--keep-added]",
		about: "remove a device, and unless --keep-added also those that joined with a code from it",
		options: ["keep-added"],
		words: [2, 2],
	},
	backup: { takes: "<file>", about: "write the database, the relay's key and the revocations into one file, without message text or sessions", options: [], words: [1, 1] },
	restore: { takes: "<file>", about: "put a backup into the data directory; the relay must not be running", options: [], words: [1, 1] },
	api: { takes: "<operation> [<json input>]", about: "run any operation of docs/api.md, such as `api settings.get`", options: [], words: [1, 2] },
};

/** A mistake in what was typed; the usage it names is shown with it. */
class Usage extends Error {
	constructor(
		problem: string,
		readonly command?: string,
	) {
		super(problem);
	}
}

const DEFAULT_DIR = join(homedir(), ".local", "share", "omp-mesh-relay");

const usageLine = (name: string): string => `omp-mesh-relay ${name}${COMMANDS[name].takes ? ` ${COMMANDS[name].takes}` : ""}`;

/** Usage of one command, of the commands that start with a word, or of everything. */
function help(topic?: string): string {
	const names = Object.keys(COMMANDS).filter(name => !topic || name === topic || name.startsWith(`${topic} `));
	const lines = names.flatMap(name => [`  ${usageLine(name)}`, `      ${COMMANDS[name].about}`]);
	return [
		"usage:",
		...lines,
		"",
		"Every command takes --dir <data directory>. It holds the database, the relay's key and the revocations, and is",
		`--dir, else OMP_MESH_RELAY_DIR, else ${DEFAULT_DIR}.`,
		...(topic ? [] : ["`help <command>` shows one command; --version prints the version."]),
	].join("\n");
}

interface Values {
	dir?: string;
	help?: boolean;
	version?: boolean;
	host?: string;
	port?: string;
	"tls-cert"?: string;
	"tls-key"?: string;
	"behind-proxy"?: boolean;
	"public-url"?: string;
	"time-zone"?: string;
	"github-url"?: string;
	"no-update-check"?: boolean;
	"update-url"?: string;
	github?: string;
	team?: string[];
	ends?: string;
	member?: string[];
	url?: string;
	hidden?: boolean;
	open?: boolean;
	"keep-added"?: boolean;
	project?: string[];
}

function parse(argv: string[]): { values: Values; positionals: string[] } {
	try {
		return parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				dir: { type: "string" },
				help: { type: "boolean", short: "h" },
				version: { type: "boolean", short: "V" },
				host: { type: "string" },
				port: { type: "string" },
				"tls-cert": { type: "string" },
				"tls-key": { type: "string" },
				"behind-proxy": { type: "boolean" },
				"public-url": { type: "string" },
				"time-zone": { type: "string" },
				"github-url": { type: "string" },
				"no-update-check": { type: "boolean" },
				"update-url": { type: "string" },
				github: { type: "string" },
				team: { type: "string", multiple: true },
				ends: { type: "string" },
				member: { type: "string", multiple: true },
				url: { type: "string" },
				hidden: { type: "boolean" },
				open: { type: "boolean" },
				"keep-added": { type: "boolean" },
				project: { type: "string", multiple: true },
			},
		});
	} catch (error) {
		// The first sentence names the option; the rest is about how Node parses.
		throw new Usage(error instanceof Error ? error.message.split(". ", 1)[0] : String(error));
	}
}

/** The command the words name, once its arguments and options are all ones it takes. */
function named(positionals: string[], values: Values): { name: string; args: string[] } {
	const [first, second] = positionals;
	const two = `${first} ${second}`;
	const name = Object.hasOwn(COMMANDS, two) ? two : Object.hasOwn(COMMANDS, first) ? first : undefined;
	if (!name) {
		const group = Object.keys(COMMANDS).some(known => known.startsWith(`${first} `));
		throw new Usage(group ? `\`${first}\` needs one of its commands${second ? `, not \`${second}\`` : ""}` : `there is no command \`${first}\``, group ? first : undefined);
	}
	const spec = COMMANDS[name];
	const args = positionals.slice(name === two ? 2 : 1);
	const extra = Object.keys(values).find(option => option !== "dir" && !spec.options.includes(option));
	if (extra) throw new Usage(`\`${name}\` does not take --${extra}`, name);
	if (args.length < spec.words[0]) throw new Usage(`\`${name}\` needs ${spec.takes}`, name);
	if (args.length > spec.words[1]) throw new Usage(`\`${name}\` does not take \`${args[spec.words[1]]}\``, name);
	return { name, args };
}

function request(name: string, args: string[], values: Values): AdminCommand {
	const need = (option: string): never => {
		throw new Usage(`\`${name}\` needs --${option}`, name);
	};
	switch (name) {
		case "invite": {
			if (values.github !== undefined) {
				if (values.member !== undefined || values.url !== undefined) throw new Usage("`invite` takes --github or --member, not both", name);
				return { cmd: "invite-github", login: values.github, projects: values.project ?? [], teams: values.team ?? [], ends: values.ends };
			}
			if (values.project !== undefined || values.team !== undefined || values.ends !== undefined) throw new Usage("--project, --team and --ends go with `invite --github`", name);
			const [member, another] = values.member ?? need("member");
			if (another !== undefined) throw new Usage("`invite` takes one --member", name);
			return { cmd: "invite", member, url: values.url };
		}
		case "console":
			return { cmd: "console", name: args[0] };
		case "project add":
			if (values.hidden && values.open) throw new Usage("`project add` takes --hidden or --open, not both", name);
			return { cmd: "project-add", name: args[0], remotes: args.slice(1), hidden: values.hidden ? true : values.open ? false : undefined };
		case "project remove-remote":
			return { cmd: "project-remove-remote", name: args[0], remote: args[1] };
		case "project remove":
			return { cmd: "project-remove", name: args[0] };
		case "project hide":
		case "project show":
			return { cmd: "project-hide", name: args[0], hidden: name === "project hide" };
		case "member add":
			return { cmd: "member-add", name: args[0], projects: values.project ?? [] };
		case "member remove":
			return { cmd: "member-remove", name: args[0], projects: values.project ?? [] };
		case "member restore":
			return { cmd: "member-restore", name: args[0] };
		case "member role":
			return { cmd: "member-role", name: args[0], role: args[1] };
		case "member suspend":
		case "member resume":
			return { cmd: "member-suspend", name: args[0], suspended: name === "member suspend" };
		case "team add":
		case "team remove":
			return { cmd: name === "team add" ? "team-add" : "team-remove", name: args[0], members: values.member ?? [], projects: values.project ?? [] };
		case "api": {
			let input: unknown;
			try {
				input = JSON.parse(args[1] ?? "{}");
			} catch {
				throw new Usage("the input of `api` must be JSON", name);
			}
			return { cmd: "api", operation: args[0], input };
		}
		case "audit":
			return { cmd: "audit" };
		case "revoke":
			return { cmd: "revoke", member: args[0], device: args[1], keepAdded: values["keep-added"] === true };
		case "backup":
			// The relay has its own working directory.
			return { cmd: "backup", file: resolve(args[0]) };
		default:
			return { cmd: "status" };
	}
}

/** Asks the relay serving `dir`. What only reads works without one, from the database. */
async function ask(dir: string, command: AdminCommand): Promise<AdminReply> {
	const socket = join(dir, ADMIN_SOCKET);
	let response: Response;
	try {
		response = await fetch("http://relay/admin", { unix: socket, method: "POST", body: JSON.stringify(command) });
	} catch {
		if ((command.cmd !== "status" && command.cmd !== "audit") || !existsSync(join(dir, DB_FILE))) {
			throw new Error(`no relay is serving ${dir}; start it with \`serve\`, or name its directory with --dir`);
		}
		const db = new Database(join(dir, DB_FILE), { readonly: true });
		try {
			if (command.cmd === "audit") return { ok: true, message: auditOf(db) };
			return { ok: true, message: "the relay is not running", status: statusOf(db, Date.now()) };
		} finally {
			db.close();
		}
	}
	return (await response.json()) as AdminReply;
}

function describeMembers(status: RelayStatus): string[] {
	return [
		"members:",
		...status.members.map(member => {
			const devices = member.devices
				.map(d => {
					const notes = d.revoked ? ["revoked"] : [...(d.vouched ? [] : ["not vouched for: gets no messages"]), ...(d.online.length ? [`online: ${d.online.join(", ")}`] : [])];
					return notes.length ? `${d.name} (${notes.join("; ")})` : d.name;
				})
				.join(", ");
			const marks = [...(member.role === "member" ? [] : [member.role]), ...(member.suspended ? ["suspended"] : [])];
			return `  ${member.name}${marks.length ? ` (${marks.join(", ")})` : ""}  projects: ${member.projects.join(", ") || "none"}  devices: ${devices || "none"}`;
		}),
	];
}

function describeProjects(status: RelayStatus): string[] {
	return ["projects:", ...status.projects.map(project => `  ${project.name}${project.hidden ? " (hidden)" : ""}${project.archived ? " (archived)" : ""}  ${project.remotes.join(" ")}`)];
}

function describeTeams(status: RelayStatus): string[] {
	return ["teams:", ...status.teams.map(team => `  ${team.name}  members: ${team.members.join(", ") || "none"}  projects: ${team.projects.join(", ") || "none"}`)];
}

function describeOpen(status: RelayStatus): string[] {
	return [
		`open deliveries: ${status.open.length}`,
		...status.open.map(({ id, from, to, state, age_s, waiting }) => {
			const held = waiting ? ` (${waiting.rule}, for ${waiting.for_s}s, waits for ${waiting.for})` : "";
			return `  ${id}  ${from} → ${to}  ${state}${held}  ${age_s}s`;
		}),
	];
}

function pem(option: string, path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`cannot read --${option} ${path}: ${fileReason(error)}`);
	}
}

async function serve(dir: string, values: Values): Promise<void> {
	const { host, port: portText } = values;
	if (!host || !portText) throw new Usage("`serve` needs --host and --port", "serve");
	const port = Number(portText);
	if (!/^\d+$/.test(portText) || port > 65535) throw new Usage(`--port must be a number from 0 to 65535, not \`${portText}\``, "serve");
	const cert = values["tls-cert"];
	const key = values["tls-key"];
	if (!cert !== !key) throw new Usage("--tls-cert and --tls-key go together", "serve");
	const tls = cert && key ? { cert: pem("tls-cert", cert), key: pem("tls-key", key) } : undefined;
	const relay = await startRelay({
		dir,
		host,
		port,
		tls,
		behindProxy: values["behind-proxy"],
		publicUrl: values["public-url"],
		timeZone: values["time-zone"],
		githubUrl: values["github-url"],
		noUpdateCheck: values["no-update-check"],
		updateUrl: values["update-url"],
		log: line => console.log(`${new Date().toISOString()} ${line}`),
	});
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
}

async function main(argv: string[]): Promise<void> {
	const { values, positionals } = parse(argv);
	if (values.version) return console.log(formatVersion());
	const asked = positionals[0] === "help";
	if (asked || values.help) {
		const words = asked ? positionals.slice(1) : positionals;
		const two = words.slice(0, 2).join(" ");
		const topic = Object.hasOwn(COMMANDS, two) ? two : words[0];
		return console.log(help(topic && Object.keys(COMMANDS).some(name => name === topic || name.startsWith(`${topic} `)) ? topic : undefined));
	}
	if (positionals.length === 0) throw new Usage("no command given");

	const { name, args } = named(positionals, values);
	const dir = resolve(values.dir ?? process.env.OMP_MESH_RELAY_DIR ?? DEFAULT_DIR);
	if (name === "serve") return serve(dir, values);
	if (name === "restore") {
		await claimSocket(join(dir, ADMIN_SOCKET));
		restoreBackup(dir, resolve(args[0]));
		console.log(`restored into ${dir}; start the relay with \`serve\``);
		// A backup cannot know what was removed after it was made.
		return console.log(
			"Sessions and service keys of the backup are void. A machine or person removed, suspended or lowered in role since it was made stays so only if the newer revoked.json is in this directory. If it was lost, do those again.",
		);
	}

	const reply = await ask(dir, request(name, args, values));
	if (!reply.ok) throw new Error(reply.error);
	if (reply.code) console.log(reply.code);
	// Beside the code, not part of it.
	if (reply.warning) console.error(reply.warning);
	if (reply.message) console.log(reply.message);
	const status = reply.status;
	if (!status) return;
	const lines =
		name === "member list"
			? describeMembers(status)
			: name === "project list"
				? describeProjects(status)
				: name === "team list"
					? describeTeams(status)
					: [
							...describeMembers(status),
							...describeProjects(status),
							...describeTeams(status),
							...describeOpen(status),
							...(status.update ? [`update available: v${status.update.available} (running ${status.update.current})`] : []),
						];
	console.log(lines.join("\n"));
}

/** A mistake in the command line shows that command's usage; a file the system refuses is named. */
function complaint(error: unknown): string {
	if (error instanceof Usage) return error.command ? `${error.message}\n\n${help(error.command)}` : `${error.message}\n\n${help()}`;
	const path = typeof error === "object" && error !== null ? Reflect.get(error, "path") : undefined;
	if (typeof path === "string" && path) return `cannot use ${path}: ${fileReason(error)}`;
	return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch(error => {
		console.error(complaint(error));
		process.exit(1);
	});
}
