/**
 * The operator's commands. They run inside the serving relay, reached through a Unix socket only its user can open,
 * and do their work through the API's operations as the command line, which stands above every role.
 */
import type { Database } from "bun:sqlite";
import { LINK_FRAGMENT, OPERATION_IDS, type Input, type OperationId, type Output, type Role, ROLES } from "@omp-mesh/api";
import { formatCode, isMemberName, isName, newSecret, parseRepo, relayUrl, repoOf, sha256, type WaitWhy } from "@omp-mesh/protocol";
import type { Env } from "./api/context";
import { dispatch } from "./api/dispatch";
import { LINK_MS } from "./api/session";
import { fileReason } from "./store/backup";
import { deliveryById, waitsFor, whyWaits } from "./store/deliveries";
import {
	activeDevices,
	anyProjectByName,
	audit,
	createCode,
	everNamed,
	freeName,
	labelOf,
	memberByName,
	type MemberRow,
	type ProjectRow,
	remotesOf,
} from "./store/directory";

export type AdminCommand =
	| { cmd: "invite"; member: string; url?: string }
	| { cmd: "invite-github"; login: string; projects: string[]; teams: string[]; ends?: string }
	/** `hidden` absent: a new project follows the relay's setting, an existing one stays as it is. */
	| { cmd: "project-add"; name: string; remotes: string[]; hidden?: boolean }
	| { cmd: "project-remove-remote"; name: string; remote: string }
	| { cmd: "project-remove"; name: string }
	| { cmd: "project-hide"; name: string; hidden: boolean }
	| { cmd: "member-add"; name: string; projects: string[] }
	| { cmd: "member-remove"; name: string; projects: string[] }
	| { cmd: "member-restore"; name: string }
	| { cmd: "member-role"; name: string; role: string }
	| { cmd: "member-suspend"; name: string; suspended: boolean }
	| { cmd: "team-add"; name: string; members: string[]; projects: string[] }
	| { cmd: "team-remove"; name: string; members: string[]; projects: string[] }
	| { cmd: "status" }
	| { cmd: "audit" }
	| { cmd: "revoke"; member: string; device: string; keepAdded?: boolean }
	| { cmd: "backup"; file: string }
	| { cmd: "console"; name?: string }
	| { cmd: "api"; operation: string; input: unknown };

export interface RelayStatus {
	/** `online` lists the device's conversations that are connected, or `(away)` within their grace period. */
	members: {
		name: string;
		role: Role;
		suspended: boolean;
		projects: string[];
		devices: { name: string; id: string; revoked: boolean; vouched: boolean; online: string[] }[];
	}[];
	projects: { name: string; hidden: boolean; archived: boolean; remotes: string[] }[];
	teams: { name: string; members: string[]; projects: string[] }[];
	/** `waiting`: for one that waits at the relay, the rule that holds it, for how long, and for whom. */
	open: { id: string; from: string; to: string; state: string; age_s: number; waiting?: { rule: WaitWhy; for_s: number; for: string } }[];
	/** Present when the running relay knows a newer release is available. */
	update?: { current: string; available: string };
}

export type AdminReply = { ok: true; code?: string; status?: RelayStatus; message?: string; warning?: string } | { ok: false; error: string };

export interface AdminEnv extends Env {
	/** `http(s)://…` that opens the console from this machine. */
	consoleUrl: string;
}

/** How many of the latest audit entries `audit` shows. */
const AUDIT_ENTRIES = 200;

export function auditOf(db: Database): string {
	const labels = new Map<string, string>();
	const label = (value: string) => {
		let found = labels.get(value);
		if (found === undefined) labels.set(value, (found = value === "cli" || !/^[0-9a-f-]{36}$/.test(value) ? value : labelOf(db, value)));
		return found;
	};
	const lines = db
		.query<{ at: number; actor: string; actor_kind: string; action: string; subject: string; result: string }, [number]>("SELECT at, actor, actor_kind, action, subject, result FROM audit ORDER BY id DESC LIMIT ?")
		.all(AUDIT_ENTRIES)
		.reverse()
		.map(row => {
			// In brackets, which no name has: a person called `relay` is not the relay.
			const actor = row.actor_kind === "relay" || row.actor_kind === "stranger" || row.actor_kind === "cli" ? `[${label(row.actor)}]` : label(row.actor);
			return `${new Date(row.at).toISOString()}  ${actor}  ${row.action}  ${label(row.subject)}${row.result === "ok" ? "" : "  (refused)"}`;
		});
	return lines.join("\n") || "nothing has happened yet";
}

/** `online` names the connected conversations of a device; a relay that is not running has none. */
export function statusOf(db: Database, now: number, online: ReadonlyMap<string, string[]> = new Map()): RelayStatus {
	const members = db
		.query<{ id: string; name: string; role: Role; suspended_at: number | null; lapsed_at: number | null }, []>("SELECT id, name, role, suspended_at, lapsed_at FROM members WHERE removed_at IS NULL ORDER BY name")
		.all();
	const names = (sql: string, id: string) => db.query<{ name: string }, [string]>(sql).all(id).map(row => row.name);
	return {
		members: members.map(member => ({
			name: member.name,
			role: member.role,
			suspended: member.suspended_at !== null || member.lapsed_at !== null,
			projects: names("SELECT p.name FROM access a JOIN projects p ON p.id = a.project_id WHERE a.member_id = ? ORDER BY p.name", member.id),
			devices: db
				.query<{ name: string; id: string; revoked_at: number | null; vouched: number }, [string]>("SELECT name, id, revoked_at, vouched FROM devices WHERE member_id = ? ORDER BY created_at, name")
				.all(member.id)
				.map(d => ({ name: d.name, id: d.id, revoked: d.revoked_at !== null, vouched: d.vouched === 1, online: online.get(d.id) ?? [] })),
		})),
		projects: db
			.query<ProjectRow, []>("SELECT id, name, hidden, archived_at, version, created_at FROM projects ORDER BY name")
			.all()
			.map(p => ({ name: p.name, hidden: p.hidden === 1, archived: p.archived_at !== null, remotes: remotesOf(db, p.id) })),
		teams: db
			.query<{ id: string; name: string }, []>("SELECT id, name FROM teams ORDER BY name")
			.all()
			.map(team => ({
				name: team.name,
				members: names("SELECT m.name FROM team_members t JOIN members m ON m.id = t.member_id WHERE t.team_id = ? ORDER BY m.name", team.id),
				projects: names("SELECT p.name FROM team_projects t JOIN projects p ON p.id = t.project_id WHERE t.team_id = ? ORDER BY p.name", team.id),
			})),
		open: db
			.query<{ id: string; from: string; to: string; state: string; accepted_at: number }, []>(
				`SELECT e.id, e.from_address AS "from", e.to_text AS "to", d.state, e.accepted_at FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id
				 WHERE d.state IN ('pending','offered','held','granted','unsure') ORDER BY e.accepted_at`,
			)
			.all()
			.map(({ accepted_at, ...row }) => {
				const held = row.state === "held" ? deliveryById(db, row.id) : undefined;
				const waiting = held && { rule: whyWaits(held), for_s: Math.floor((now - (held.held_at ?? accepted_at)) / 1000), for: waitsFor(db, held, now, held.mail_to !== null) };
				return { ...row, age_s: Math.floor((now - accepted_at) / 1000), waiting };
			}),
	};
}

/** Only the shape is checked here; each command checks its own values. */
export function parseAdminCommand(value: unknown): AdminCommand | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const field = (key: string): unknown => Reflect.get(value, key);
	const text = (key: string) => {
		const found = field(key);
		return typeof found === "string" ? found : undefined;
	};
	const list = (key: string) => {
		const items = field(key);
		return Array.isArray(items) && items.every((item): item is string => typeof item === "string") ? items : undefined;
	};
	const flag = (key: string) => {
		const found = field(key);
		return typeof found === "boolean" ? found : undefined;
	};
	const cmd = text("cmd");
	const name = text("name");
	const member = text("member");
	switch (cmd) {
		case "invite":
			return member === undefined ? undefined : { cmd, member, url: text("url") };
		case "invite-github": {
			const login = text("login");
			const projects = list("projects");
			const teams = list("teams");
			return login === undefined || !projects || !teams ? undefined : { cmd, login, projects, teams, ends: text("ends") };
		}
		case "project-add": {
			const remotes = list("remotes");
			return name === undefined || !remotes ? undefined : { cmd, name, remotes, hidden: flag("hidden") };
		}
		case "project-remove-remote": {
			const remote = text("remote");
			return name === undefined || remote === undefined ? undefined : { cmd, name, remote };
		}
		case "project-remove":
		case "member-restore":
			return name === undefined ? undefined : { cmd, name };
		case "project-hide":
			return name === undefined ? undefined : { cmd, name, hidden: field("hidden") === true };
		case "member-add":
		case "member-remove": {
			const projects = list("projects");
			return name === undefined || !projects ? undefined : { cmd, name, projects };
		}
		case "member-role": {
			const role = text("role");
			return name === undefined || role === undefined ? undefined : { cmd, name, role };
		}
		case "member-suspend":
			return name === undefined ? undefined : { cmd, name, suspended: field("suspended") === true };
		case "team-add":
		case "team-remove": {
			const members = list("members");
			const projects = list("projects");
			return name === undefined || !members || !projects ? undefined : { cmd, name, members, projects };
		}
		case "status":
		case "audit":
			return { cmd };
		case "revoke": {
			const device = text("device");
			return member === undefined || device === undefined ? undefined : { cmd, member, device, keepAdded: field("keepAdded") === true };
		}
		case "backup": {
			const file = text("file");
			return file === undefined ? undefined : { cmd, file };
		}
		case "console":
			return { cmd, name };
		case "api": {
			const operation = text("operation");
			return operation === undefined ? undefined : { cmd, operation, input: field("input") ?? {} };
		}
		default:
			return undefined;
	}
}

/** A problem with the request, worded for the person who made it. */
class Refused extends Error {}

/** `hint` is what to do about an unknown name; only a command that adds something should suggest creating it. */
function requireProject(db: Database, name: string, hint = "`project list` shows them"): ProjectRow {
	const project = anyProjectByName(db, name);
	if (!project) throw new Refused(`there is no project ${name}; ${hint}`);
	return project;
}

function requireMember(db: Database, name: string): MemberRow {
	const member = memberByName(db, name);
	if (!member) throw new Refused(`there is no member ${name}; \`member list\` shows them`);
	return member;
}

function requireTeam(db: Database, name: string): { id: string; version: number } {
	const team = db.query<{ id: string; version: number }, [string]>("SELECT id, version FROM teams WHERE name = ?").get(name);
	if (!team) throw new Refused(`there is no team ${name}; \`team list\` shows them`);
	return team;
}

/** Runs one operation as the command line. */
async function run<K extends OperationId>(env: Env, id: K, input: Input<K>): Promise<Output<K>> {
	return (await dispatch(env, { kind: "cli" }, id, input)).output;
}

export async function runAdmin(env: AdminEnv, command: AdminCommand): Promise<AdminReply> {
	try {
		return await execute(env, command);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!(error instanceof Refused)) env.hub.log(`admin ${command.cmd} failed: ${message}`);
		return { ok: false, error: message };
	}
}

/** Finds the member or checks that their name is free to add. */
function memberBeforeAdd(db: Database, name: string): MemberRow | undefined {
	if (!isMemberName(name)) throw new Refused(`${name} is not a member name; use a-z, 0-9 and -, at most 24`);
	const member = memberByName(db, name);
	if (member) return member;
	const known = everNamed(db, name);
	if (known) {
		const other = freeName(name, each => everNamed(db, each) !== undefined);
		throw new Refused(
			known.name === name
				? `${name} was a member and was removed. Their name is signed into what their machines vouched for, so nobody else gets it: add another person as \`member add ${other} --project <project>\`. To bring the same person back: \`member restore ${name}\``
				: `${name} was the name of ${known.name}; names are never given out twice, so add another person as ${other}`,
		);
	}
	return undefined;
}

async function createMember(env: Env, name: string): Promise<MemberRow> {
	await run(env, "people.create", { id: crypto.randomUUID(), name });
	return requireMember(env.hub.store.db, name);
}

async function execute(env: AdminEnv, command: AdminCommand): Promise<AdminReply> {
	const { hub } = env;
	const db = hub.store.db;
	switch (command.cmd) {
		case "invite": {
			if (!isMemberName(command.member)) throw new Refused(`${command.member} is not a member name; use a-z, 0-9 and -, at most 24`);
			const url = command.url === undefined ? env.codeUrl : relayUrl(command.url);
			if (!url) throw new Refused("give the address clients use: --url wss://host[:port] (ws:// only on loopback)");
			// A typing mistake must not make a person up.
			const member = memberByName(db, command.member);
			if (!member) {
				const way = everNamed(db, command.member) ? `they were removed; \`member restore ${command.member}\` brings them back` : `add them first: \`member add ${command.member}\``;
				throw new Refused(`there is no member ${command.member}; ${way}`);
			}
			if (member.suspended_at !== null) throw new Refused(`${command.member} is suspended; \`member resume ${command.member}\` lifts that`);
			if (member.lapsed_at !== null) throw new Refused(`${command.member} is suspended: they left the organization or their invitation ended`);
			const code = hub.store.tx(now => {
				const { id, secret } = createCode(db, member.id, null, now);
				audit(db, now, "cli", "invite", id, { person: member.id });
				return { id, secret };
			});
			hub.log(`made a join code for ${command.member}`);
			const devices = activeDevices(db, member.id).map(device => device.name);
			const warning =
				devices.length === 0
					? undefined
					: `${command.member} already has ${devices.join(", ")}. A machine that joins with this code gets no messages and can send none while they are active, since none of them vouches for it. For another machine of ${command.member}, run \`/mesh connect\` on one of theirs instead; if theirs are lost, revoke them.`;
			return { ok: true, code: formatCode({ ...code, relayKey: hub.key.publicKey, url }), warning };
		}
		case "invite-github": {
			const projects = command.projects.map(name => requireProject(db, name).id);
			const teams = command.teams.map(name => requireTeam(db, name).id);
			const { link, invitation, person } = await run(env, "invitations.create", { id: crypto.randomUUID(), login: command.login, projects, teams, ends: command.ends });
			const who = person ? `${person.name} already signs in with that account and now has this too` : `invited GitHub account ${invitation?.login}`;
			return { ok: true, message: `${who}\nSend them this address; they sign in with GitHub: ${link}` };
		}
		case "project-add": {
			if (!isName(command.name)) throw new Refused(`${command.name} is not a project name; use a-z, 0-9 and -, at most 24`);
			const repos = command.remotes.map(remote => {
				const repo = repoOf(remote) ?? parseRepo(remote);
				if (!repo) throw new Refused(`${remote} names no repository; give a clone URL such as https://github.com/acme/web-app`);
				return repo;
			});
			if (repos.length === 0) throw new Refused("give at least one repository of the project");
			const known = anyProjectByName(db, command.name);
			if (!known) await run(env, "projects.create", { id: crypto.randomUUID(), name: command.name, repositories: repos, hidden: command.hidden });
			else {
				await run(env, "projects.addRepositories", { project: known.id, repositories: repos });
				if (command.hidden !== undefined) await run(env, "projects.update", { project: known.id, hidden: command.hidden, version: requireProject(db, command.name).version });
			}
			const project = requireProject(db, command.name);
			const note = project.hidden ? " (listed only to those on it; `project show` lists it to everyone)" : "";
			return { ok: true, message: `${command.name}: ${repos.join(", ")}${note}` };
		}
		case "project-remove-remote": {
			const project = requireProject(db, command.name);
			const { repositories } = await run(env, "projects.removeRepository", { project: project.id, repository: command.remote, version: project.version });
			const repo = repoOf(command.remote) ?? parseRepo(command.remote);
			return { ok: true, message: `removed ${repo} from ${command.name}${repositories.length ? "" : `; no repository is left, \`project remove ${command.name}\` deletes it`}` };
		}
		case "project-remove": {
			const project = requireProject(db, command.name);
			await run(env, "projects.delete", { project: project.id, version: project.version });
			return { ok: true, message: `removed project ${command.name}` };
		}
		case "project-hide": {
			const project = requireProject(db, command.name);
			await run(env, "projects.update", { project: project.id, hidden: command.hidden, version: project.version });
			return { ok: true, message: `${command.name} is ${command.hidden ? "hidden from whoever is not on it" : "listed for everyone on the relay"}` };
		}
		case "member-add": {
			// All of them first, so that a typing mistake changes nothing.
			const projects = command.projects.length
				? command.projects.map(name => requireProject(db, name, `\`project list\` shows them, \`project add ${name} <remote>\` creates one`))
				: undefined;
			const existing = memberBeforeAdd(db, command.name);
			const member = existing ?? (await createMember(env, command.name));
			if (!projects) {
				if (existing) return { ok: true, message: `${command.name} is already a member; no changes made` };
				const message = `added ${command.name} with no project access`;
				hub.log(message);
				return { ok: true, message };
			}
			for (const project of projects) await run(env, "projects.addPerson", { project: project.id, person: member.id });
			const on = db
				.query<{ name: string }, [string]>("SELECT p.name FROM access a JOIN projects p ON p.id = a.project_id WHERE a.member_id = ? ORDER BY p.name")
				.all(member.id)
				.map(row => row.name);
			const message = `${command.name} is on ${on.join(", ") || "no project yet"}`;
			hub.log(message);
			return { ok: true, message };
		}
		case "member-remove": {
			const member = requireMember(db, command.name);
			if (command.projects.length === 0) {
				await run(env, "people.remove", { person: member.id, version: member.version });
				return { ok: true, message: `removed ${command.name} and revoked their devices` };
			}
			const projects = command.projects.map(name => requireProject(db, name));
			for (const project of projects) {
				if (!db.query("SELECT 1 FROM project_members WHERE project_id = ? AND member_id = ?").get(project.id, member.id)) throw new Refused(`${command.name} is not on ${project.name}`);
			}
			const still: string[] = [];
			for (const project of projects) {
				const { remains } = await run(env, "projects.removePerson", { project: project.id, person: member.id, version: requireProject(db, project.name).version });
				if (remains.length > 0) still.push(`still on ${project.name} through team ${remains.map(reason => reason.team?.name).join(", ")}`);
			}
			const message = [`${command.name} is off ${command.projects.join(", ")}`, ...still].join("; ");
			hub.log(message);
			return { ok: true, message };
		}
		case "member-restore": {
			const known = everNamed(db, command.name);
			if (!known) throw new Refused(`there is no member ${command.name}; \`member list\` shows them`);
			if (known.removed_at === null) throw new Refused(`${known.name} was not removed`);
			await run(env, "people.restore", { person: known.id, version: known.version });
			return { ok: true, message: `${known.name} is a member again, with no project and no device: \`member add ${known.name} --project <project>\`, then \`invite --member ${known.name}\`` };
		}
		case "member-role": {
			const member = requireMember(db, command.name);
			const role = ROLES.find(each => each === command.role);
			if (!role) throw new Refused(`the roles are ${ROLES.join(", ")}`);
			await run(env, "people.setRole", { person: member.id, role, version: member.version });
			return { ok: true, message: `${command.name} is ${role === "member" ? "a member" : `an ${role}`}` };
		}
		case "member-suspend": {
			const member = requireMember(db, command.name);
			await run(env, command.suspended ? "people.suspend" : "people.unsuspend", { person: member.id, version: member.version });
			return { ok: true, message: `${command.name} is ${command.suspended ? "suspended" : "no longer suspended"}` };
		}
		case "team-add": {
			if (!isName(command.name)) throw new Refused(`${command.name} is not a team name; use a-z, 0-9 and -, at most 24`);
			const members = command.members.map(name => requireMember(db, name));
			const projects = command.projects.map(name => requireProject(db, name));
			if (!db.query("SELECT 1 FROM teams WHERE name = ?").get(command.name)) await run(env, "teams.create", { id: crypto.randomUUID(), name: command.name });
			const team = requireTeam(db, command.name).id;
			for (const member of members) await run(env, "teams.addMember", { team, person: member.id });
			for (const project of projects) await run(env, "teams.addProject", { team, project: project.id });
			const now = await run(env, "teams.get", { team });
			const message = `team ${command.name}: ${now.members.map(m => m.name).join(", ") || "nobody"}; projects: ${now.projects.map(p => p.name).join(", ") || "none"}`;
			hub.log(message);
			return { ok: true, message };
		}
		case "team-remove": {
			const team = requireTeam(db, command.name);
			if (command.members.length === 0 && command.projects.length === 0) {
				await run(env, "teams.delete", { team: team.id, version: team.version });
				hub.log(`removed team ${command.name}`);
				return { ok: true, message: `removed team ${command.name}` };
			}
			const members = command.members.map(name => requireMember(db, name));
			const projects = command.projects.map(name => requireProject(db, name));
			// Each removal raises the team's version.
			for (const member of members) await run(env, "teams.removeMember", { team: team.id, person: member.id, version: requireTeam(db, command.name).version });
			for (const project of projects) await run(env, "teams.removeProject", { team: team.id, project: project.id, version: requireTeam(db, command.name).version });
			const message = `took ${[...command.members, ...command.projects].join(", ")} off team ${command.name}`;
			hub.log(message);
			return { ok: true, message };
		}
		case "status": {
			const online = new Map<string, string[]>();
			for (const c of hub.live.values()) {
				const list = online.get(c.deviceId);
				const entry = c.conn ? c.address : `${c.address} (away)`;
				if (list) list.push(entry);
				else online.set(c.deviceId, [entry]);
			}
			const status = statusOf(db, hub.store.now(), online);
			const available = env.updates.availableVersion;
			if (available) status.update = { current: env.updates.version, available };
			return { ok: true, status };
		}
		case "audit":
			return { ok: true, message: auditOf(db) };
		case "revoke": {
			const member = requireMember(db, command.member);
			const device = activeDevices(db, member.id).find(d => d.name === command.device);
			if (!device) throw new Refused(`${command.member} has no active device ${command.device}; see status`);
			const { removed, kept } = await run(env, "machines.remove", { machine: device.id, keep_added: command.keepAdded });
			const lines = [`revoked ${command.member}'s ${removed.map(d => d.name).join(", ")}`];
			if (kept.length > 0) lines.push(`kept, though added through ${command.device}: ${kept.map(d => d.name).join(", ")}`);
			return { ok: true, message: lines.join("\n") };
		}
		case "backup":
			try {
				await hub.backup(command.file);
			} catch (error) {
				throw new Refused(`cannot write ${command.file}: ${fileReason(error)}`);
			}
			hub.log(`wrote a backup to ${command.file}`);
			return { ok: true, message: `backup written to ${command.file}\nIt holds the relay's private key: keep it as safe as the data directory. \`restore <file>\` puts it back.` };
		case "console":
			return consoleLink(env, command.name);
		case "api": {
			const id = OPERATION_IDS.find(each => each === command.operation);
			if (!id) throw new Refused(`there is no operation ${command.operation}; docs/api.md lists them`);
			// The dispatcher checks the input against the operation's own shape.
			const output = await run(env, id, command.input as Input<typeof id>);
			return { ok: true, message: typeof output === "string" ? output.trimEnd() : JSON.stringify(output, null, 2) };
		}
	}
}

/** A link that signs a browser in as an owner. On a relay without one, `name` becomes the first. */
async function consoleLink(env: AdminEnv, name: string | undefined): Promise<AdminReply> {
	const { hub } = env;
	const db = hub.store.db;
	const owners = db
		.query<{ name: string }, []>("SELECT name FROM members WHERE role = 'owner' AND removed_at IS NULL AND suspended_at IS NULL AND lapsed_at IS NULL ORDER BY created_at, name")
		.all()
		.map(row => row.name);
	const wanted = name ?? owners[0];
	if (wanted === undefined) throw new Refused("there is no owner yet: `console <name>` makes that person the first one");
	if (owners.length === 0) {
		const member = memberBeforeAdd(db, wanted) ?? (await createMember(env, wanted));
		if (member.suspended_at !== null) throw new Refused(`${wanted} is suspended; \`member resume ${wanted}\` lifts that`);
		if (member.lapsed_at !== null) throw new Refused(`${wanted} left the organization or their invitation ended; unlink their GitHub account first (\`api people.unlinkGithub\`)`);
		await run(env, "people.setRole", { person: member.id, role: "owner", version: member.version });
	} else if (!owners.includes(wanted)) {
		throw new Refused(`${wanted} is not an owner; \`member role ${wanted} owner\` makes them one`);
	}
	const member = requireMember(db, wanted);
	const token = newSecret();
	hub.store.tx(now => {
		db.query("INSERT INTO owner_links(hash, member_id, expires_at) VALUES(?, ?, ?)").run(sha256(token), member.id, now + LINK_MS);
		audit(db, now, "cli", "console_link", member.name, { person: member.id });
	});
	hub.log(`made a console link for ${member.name}`);
	return { ok: true, message: `${env.consoleUrl}/#${LINK_FRAGMENT}=${token}`, warning: `Opens the console as ${member.name}. It works once, within a minute.` };
}
