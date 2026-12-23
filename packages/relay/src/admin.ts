/** The operator's commands. They run inside the serving relay, reached through a Unix socket only its user can open. */
import type { Database } from "bun:sqlite";
import { formatCode, isMemberName, isName, MAX_FRAME_BYTES, parseRepo, relayUrl, repoOf } from "@omp-mesh/protocol";
import type { Hub } from "./hub";
import { fileReason } from "./store/backup";
import { refuseMember, refuseProject } from "./store/deliveries";
import {
	activeDevices,
	audit,
	createCode,
	createMember,
	everNamed,
	freeName,
	fullCatalog,
	isOnProject,
	memberByName,
	type ProjectRow,
	projectByName,
	projectMembers,
	remotesOf,
} from "./store/directory";

export type AdminCommand =
	| { cmd: "invite"; member: string; url?: string }
	| { cmd: "project-add"; name: string; remotes: string[]; hidden: boolean }
	| { cmd: "project-remove-remote"; name: string; remote: string }
	| { cmd: "project-remove"; name: string }
	| { cmd: "project-hide"; name: string; hidden: boolean }
	| { cmd: "member-add"; name: string; projects: string[] }
	| { cmd: "member-remove"; name: string; projects: string[] }
	| { cmd: "member-restore"; name: string }
	| { cmd: "status" }
	| { cmd: "audit" }
	| { cmd: "revoke"; member: string; device: string; keepAdded?: boolean }
	| { cmd: "backup"; file: string };

export interface RelayStatus {
	/** `online` lists the device's conversations that are connected, or `(away)` within their grace period. */
	members: { name: string; projects: string[]; devices: { name: string; id: string; revoked: boolean; vouched: boolean; online: string[] }[] }[];
	projects: { name: string; hidden: boolean; remotes: string[] }[];
	open: { id: string; from: string; to: string; state: string; age_s: number }[];
}

export type AdminReply = { ok: true; code?: string; status?: RelayStatus; message?: string; warning?: string } | { ok: false; error: string };

/** How many of the latest audit entries `audit` shows. */
const AUDIT_ENTRIES = 200;

export function auditOf(db: Database): string {
	const devices = new Map(
		db
			.query<{ id: string; label: string }, []>("SELECT d.id, m.name || '''s ' || d.name AS label FROM devices d JOIN members m ON m.id = d.member_id")
			.all()
			.map(row => [row.id, row.label]),
	);
	const lines = db
		.query<{ at: number; actor: string; action: string; subject: string }, [number]>("SELECT at, actor, action, subject FROM audit ORDER BY id DESC LIMIT ?")
		.all(AUDIT_ENTRIES)
		.reverse()
		.map(row => `${new Date(row.at).toISOString()}  ${devices.get(row.actor) ?? row.actor}  ${row.action}  ${devices.get(row.subject) ?? row.subject}`);
	return lines.join("\n") || "nothing has happened yet";
}

/** `online` names the connected conversations of a device; a relay that is not running has none. */
export function statusOf(db: Database, now: number, online: ReadonlyMap<string, string[]> = new Map()): RelayStatus {
	const members = db.query<{ id: string; name: string }, []>("SELECT id, name FROM members WHERE removed_at IS NULL ORDER BY name").all();
	return {
		members: members.map(member => ({
			name: member.name,
			projects: db
				.query<{ name: string }, [string]>("SELECT p.name FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.member_id = ? ORDER BY p.name")
				.all(member.id)
				.map(row => row.name),
			devices: db
				.query<{ name: string; id: string; revoked_at: number | null; vouched: number }, [string]>("SELECT name, id, revoked_at, vouched FROM devices WHERE member_id = ? ORDER BY created_at, name")
				.all(member.id)
				.map(d => ({ name: d.name, id: d.id, revoked: d.revoked_at !== null, vouched: d.vouched === 1, online: online.get(d.id) ?? [] })),
		})),
		projects: db
			.query<ProjectRow, []>("SELECT id, name, hidden FROM projects ORDER BY name")
			.all()
			.map(p => ({ name: p.name, hidden: p.hidden === 1, remotes: remotesOf(db, p.id) })),
		open: db
			.query<{ id: string; from: string; to: string; state: string; accepted_at: number }, []>(
				`SELECT e.id, e.from_address AS "from", e.to_text AS "to", d.state, e.accepted_at FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id
				 WHERE d.state IN ('pending','offered','held','granted','unsure') ORDER BY e.accepted_at`,
			)
			.all()
			.map(({ accepted_at, ...row }) => ({ ...row, age_s: Math.floor((now - accepted_at) / 1000) })),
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
	const cmd = text("cmd");
	const name = text("name");
	const member = text("member");
	switch (cmd) {
		case "invite":
			return member === undefined ? undefined : { cmd, member, url: text("url") };
		case "project-add": {
			const remotes = list("remotes");
			return name === undefined || !remotes ? undefined : { cmd, name, remotes, hidden: field("hidden") === true };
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
		default:
			return undefined;
	}
}

/** A problem with the request, worded for the person who made it. */
class Refused extends Error {}

/** `hint` is what to do about an unknown name; only a command that adds something should suggest creating it. */
function requireProject(db: Database, name: string, hint = "`project list` shows them"): ProjectRow {
	const project = projectByName(db, name);
	if (!project) throw new Refused(`there is no project ${name}; ${hint}`);
	return project;
}

function repository(remote: string): string {
	const repo = repoOf(remote) ?? parseRepo(remote);
	if (!repo) throw new Refused(`${remote} names no repository; give a clone URL such as https://github.com/acme/web-app`);
	return repo;
}

/** `defaultUrl` is absent when only the operator knows where clients reach the relay. */
export function runAdmin(hub: Hub, command: AdminCommand, defaultUrl: string | undefined): AdminReply {
	try {
		return run(hub, command, defaultUrl);
	} catch (error) {
		if (error instanceof Refused) return { ok: false, error: error.message };
		hub.log(`admin ${command.cmd} failed: ${error instanceof Error ? error.message : String(error)}`);
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function run(hub: Hub, command: AdminCommand, defaultUrl: string | undefined): AdminReply {
	const db = hub.store.db;
	switch (command.cmd) {
		case "invite": {
			if (!isMemberName(command.member)) throw new Refused(`${command.member} is not a member name; use a-z, 0-9 and -, at most 24`);
			const url = command.url === undefined ? defaultUrl : relayUrl(command.url);
			if (!url) throw new Refused("give the address clients use: --url wss://host[:port] (ws:// only on loopback)");
			// A typing mistake must not make a person up.
			const member = memberByName(db, command.member);
			if (!member) {
				const way = everNamed(db, command.member) ? `they were removed; \`member restore ${command.member}\` brings them back` : `add them first: \`member add ${command.member} --project <project>\``;
				throw new Refused(`there is no member ${command.member}; ${way}`);
			}
			const code = hub.store.tx(now => {
				const made = createCode(db, member.id, null, now);
				audit(db, now, "cli", "invite", made.id);
				return made;
			});
			hub.log(`made a join code for ${command.member}`);
			const devices = activeDevices(db, member.id).map(device => device.name);
			const warning =
				devices.length === 0
					? undefined
					: `${command.member} already has ${devices.join(", ")}. A machine that joins with this code gets no messages and can send none while they are active, since none of them vouches for it. For another machine of ${command.member}, run \`/mesh connect\` on one of theirs instead; if theirs are lost, revoke them.`;
			return { ok: true, code: formatCode({ ...code, relayKey: hub.key.publicKey, url }), warning };
		}
		case "project-add": {
			if (!isName(command.name)) throw new Refused(`${command.name} is not a project name; use a-z, 0-9 and -, at most 24`);
			const repos = command.remotes.map(repository);
			if (repos.length === 0) throw new Refused("give at least one repository of the project");
			hub.store.tx(now => {
				db.query("INSERT OR IGNORE INTO projects(id, name, hidden, created_at) VALUES(?, ?, ?, ?)").run(crypto.randomUUID(), command.name, command.hidden ? 1 : 0, now);
				const project = requireProject(db, command.name);
				if (command.hidden) db.query("UPDATE projects SET hidden = 1 WHERE id = ?").run(project.id);
				for (const repo of repos) db.query("INSERT OR IGNORE INTO project_remotes(project_id, repo) VALUES(?, ?)").run(project.id, repo);
				const catalog = fullCatalog(db);
				const frame = JSON.stringify({ t: "catalog", payload: JSON.stringify(catalog), sig: "-".repeat(86) });
				if (catalog.projects.length > 512 || remotesOf(db, project.id).length > 256 || Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
					throw new Refused("the list of projects would no longer fit one frame; remove repositories first");
				}
				audit(db, now, "cli", "project_add", command.name);
			});
			hub.refresh(new Set(), [command.name]);
			hub.log(`project ${command.name} covers ${repos.join(", ")}`);
			return { ok: true, message: `${command.name}: ${repos.join(", ")}` };
		}
		case "project-remove-remote": {
			const repo = repository(command.remote);
			hub.store.tx(now => {
				const project = requireProject(db, command.name);
				const removed = db.query("DELETE FROM project_remotes WHERE project_id = ? AND repo = ?").run(project.id, repo);
				if (removed.changes === 0) throw new Refused(`${command.name} does not list ${repo}`);
				audit(db, now, "cli", "project_remove_remote", command.name);
			});
			hub.refresh(new Set(), [command.name]);
			hub.log(`removed ${repo} from project ${command.name}`);
			const left = remotesOf(db, requireProject(db, command.name).id).length;
			return { ok: true, message: `removed ${repo} from ${command.name}${left ? "" : `; no repository is left, \`project remove ${command.name}\` deletes it`}` };
		}
		case "project-remove": {
			const project = requireProject(db, command.name);
			const members = new Set(projectMembers(db, project.id).map(member => member.id));
			// First, so that whoever sent something for it hears before the record goes.
			hub.commit(fx => refuseProject(db, fx, project.id));
			hub.store.tx(now => {
				db.query("DELETE FROM envelopes WHERE id IN (SELECT envelope_id FROM deliveries WHERE project_id = ?)").run(project.id);
				db.query("DELETE FROM projects WHERE id = ?").run(project.id);
				audit(db, now, "cli", "project_remove", command.name);
			});
			hub.refresh(members, []);
			hub.log(`removed project ${command.name}`);
			return { ok: true, message: `removed project ${command.name}` };
		}
		case "project-hide": {
			const project = requireProject(db, command.name);
			hub.store.tx(now => {
				db.query("UPDATE projects SET hidden = ? WHERE id = ?").run(command.hidden ? 1 : 0, project.id);
				audit(db, now, "cli", command.hidden ? "project_hide" : "project_show", command.name);
			});
			hub.refresh(new Set(projectMembers(db, project.id).map(member => member.id)), [command.name]);
			const message = `${command.name} is ${command.hidden ? "hidden from whoever is not on it" : "listed for everyone on the relay"}`;
			hub.log(`project ${message}`);
			return { ok: true, message };
		}
		case "member-add": {
			if (!isMemberName(command.name)) throw new Refused(`${command.name} is not a member name; use a-z, 0-9 and -, at most 24`);
			const id = hub.store.tx(now => {
				const projects = command.projects.map(name => requireProject(db, name, `\`project list\` shows them, \`project add ${name} <remote>\` creates one`));
				const known = everNamed(db, command.name);
				if (known && known.removed_at !== null) {
					const other = freeName(command.name, name => everNamed(db, name) !== undefined);
					throw new Refused(
						`${command.name} was a member and was removed. Their name is signed into what their machines vouched for, so nobody else gets it: add another person as \`member add ${other} --project <project>\`. To bring the same person back: \`member restore ${command.name}\``,
					);
				}
				const member = known ?? createMember(db, command.name, now);
				for (const project of projects) db.query("INSERT OR IGNORE INTO project_members(project_id, member_id) VALUES(?, ?)").run(project.id, member.id);
				audit(db, now, "cli", "member_add", command.name);
				return member.id;
			});
			hub.refresh(new Set([id]), command.projects);
			const on = db
				.query<{ name: string }, [string]>("SELECT p.name FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.member_id = ? ORDER BY p.name")
				.all(id)
				.map(row => row.name);
			const message = `${command.name} is on ${on.join(", ") || "no project yet"}`;
			hub.log(message);
			return { ok: true, message };
		}
		case "member-remove":
			return removeMember(hub, command.name, command.projects);
		case "member-restore": {
			const known = everNamed(db, command.name);
			if (!known) throw new Refused(`there is no member ${command.name}; \`member list\` shows them`);
			if (known.removed_at === null) throw new Refused(`${command.name} was not removed`);
			hub.store.tx(now => {
				db.query("UPDATE members SET removed_at = NULL WHERE id = ?").run(known.id);
				audit(db, now, "cli", "member_restore", command.name);
			});
			hub.log(`${command.name} is a member again`);
			return { ok: true, message: `${command.name} is a member again, with no project and no device: \`member add ${command.name} --project <project>\`, then \`invite --member ${command.name}\`` };
		}
		case "status": {
			const online = new Map<string, string[]>();
			for (const c of hub.live.values()) {
				const list = online.get(c.deviceId);
				const entry = c.conn ? c.address : `${c.address} (away)`;
				if (list) list.push(entry);
				else online.set(c.deviceId, [entry]);
			}
			return { ok: true, status: statusOf(db, hub.store.now(), online) };
		}
		case "audit":
			return { ok: true, message: auditOf(db) };
		case "revoke": {
			const member = memberByName(db, command.member);
			if (!member) throw new Refused(`there is no member ${command.member}; \`member list\` shows them`);
			const device = activeDevices(db, member.id).find(d => d.name === command.device);
			if (!device) throw new Refused(`${command.member} has no active device ${command.device}; see status`);
			const { removed, kept } = hub.revoke(device.id, "cli", "removed", command.keepAdded);
			const lines = [`revoked ${command.member}'s ${removed.map(d => d.name).join(", ")}`];
			if (kept.length > 0) lines.push(`kept, though added through ${command.device}: ${kept.map(d => d.name).join(", ")}`);
			return { ok: true, message: lines.join("\n") };
		}
		case "backup":
			try {
				hub.store.backup(command.file, hub.backupFiles());
			} catch (error) {
				throw new Refused(`cannot write ${command.file}: ${fileReason(error)}`);
			}
			hub.log(`wrote a backup to ${command.file}`);
			return { ok: true, message: `backup written to ${command.file}\nIt holds the relay's private key: keep it as safe as the data directory. \`restore <file>\` puts it back.` };
	}
}

/** With `projects`, takes the person off them; without, removes the person and revokes their devices. */
function removeMember(hub: Hub, name: string, names: string[]): AdminReply {
	const db = hub.store.db;
	const member = memberByName(db, name);
	if (!member) throw new Refused(`there is no member ${name}; \`member list\` shows them`);
	const all = names.length === 0;
	const projects = all
		? db.query<ProjectRow, [string]>("SELECT p.id, p.name, p.hidden FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.member_id = ?").all(member.id)
		: names.map(project => requireProject(db, project));
	for (const project of projects) {
		if (!isOnProject(db, member.id, project.id)) throw new Refused(`${name} is not on ${project.name}`);
	}
	// First: it gives back what those devices had taken, which then is refused with the rest.
	if (all) for (const device of activeDevices(db, member.id)) hub.revoke(device.id, "cli", "removed", true);
	hub.commit((fx, now) => {
		for (const project of projects) {
			db.query("DELETE FROM project_members WHERE project_id = ? AND member_id = ?").run(project.id, member.id);
			refuseMember(db, fx, member.id, project.id, now);
		}
		audit(db, now, "cli", "member_remove", name);
	});
	if (all) {
		hub.store.tx(now => {
			db.query("UPDATE members SET removed_at = ? WHERE id = ?").run(now, member.id);
			db.query("UPDATE enroll_codes SET expires_at = ? WHERE member_id = ? AND device_id IS NULL").run(now, member.id);
		});
	}
	hub.refresh(new Set([member.id]), projects.map(project => project.name));
	const message = all ? `removed ${name} and revoked their devices` : `${name} is off ${names.join(", ")}`;
	hub.log(message);
	return { ok: true, message };
}
