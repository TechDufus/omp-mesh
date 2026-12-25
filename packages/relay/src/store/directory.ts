import type { Database } from "bun:sqlite";
import type { AuditEvent, OperationId, Role } from "@omp-mesh/api";
import { type Catalog, CODE_TTL_MS, type MeshDevice, newSecret, ownerOf, sha256 } from "@omp-mesh/protocol";

export interface MemberRow {
	id: string;
	name: string;
	role: Role;
	created_at: number;
	removed_at: number | null;
	/** By an admin. */
	suspended_at: number | null;
	/** Because no reason to be here holds: see `identities.ts`. */
	lapsed_at: number | null;
	version: number;
}

export interface ProjectRow {
	id: string;
	name: string;
	hidden: number;
	archived_at: number | null;
	version: number;
	created_at: number;
}

/** A project in use, with what a catalog says of it. */
export interface ListedProject {
	id: string;
	name: string;
	/** Everyone on the relay sees it. */
	listed: boolean;
	remotes: string[];
}

/** Why a device was removed, as it is told to it. */
export type Removal = "removed" | "code_reused" | "left";

export interface DeviceRow {
	id: string;
	member_id: string;
	name: string;
	key: string;
	revoked_at: number | null;
	revoked_why: Removal | null;
	/** 1 once it counts as the person's own: see {@link settleVouched}. */
	vouched: number;
}

export interface CodeRow {
	id: string;
	member_id: string;
	secret_hash: string;
	made_by: string | null;
	expires_at: number;
	device_id: string | null;
	/** A browser session made it. */
	via_session: number;
}

/** A member's devices are listed with every certificate, and the list has to fit one frame. */
export const MAX_DEVICES_PER_MEMBER = 16;

export function audit(db: Database, now: number, actor: string, action: OperationId | AuditEvent, subject: string, about: { person?: string; address?: string; refused?: boolean } = {}): void {
	// `actor` is an id, or 'cli', 'relay' or 'stranger', which no id reads like.
	db.query(
		`INSERT INTO audit(at, actor, action, subject, person, address, result, actor_kind, actor_person)
		 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7,
			CASE WHEN ?2 IN ('cli', 'relay', 'stranger') THEN ?2 WHEN m.id IS NOT NULL THEN 'person' WHEN k.id IS NOT NULL THEN 'key' WHEN d.id IS NOT NULL THEN 'machine' ELSE 'unknown' END,
			coalesce(m.id, k.maker, d.member_id)
		 FROM (SELECT 1) LEFT JOIN members m ON m.id = ?2 LEFT JOIN service_keys k ON k.id = ?2 LEFT JOIN devices d ON d.id = ?2`,
	).run(now, actor, action, subject, about.person ?? null, about.address ?? null, about.refused ? "refused" : "ok");
}

const LABELS = [
	"SELECT name AS label FROM members WHERE id = ?",
	"SELECT m.name || '''s ' || d.name AS label FROM devices d JOIN members m ON m.id = d.member_id WHERE d.id = ?",
	"SELECT 'key ' || name AS label FROM service_keys WHERE id = ?",
	"SELECT 'team ' || name AS label FROM teams WHERE id = ?",
	"SELECT 'project ' || name AS label FROM projects WHERE id = ?",
];

/**
 * What the audit log calls an id or an actor: a person, a machine, a key, a team, a project or the command line.
 * Whatever is gone, or was never an id, stays as it is written.
 */
export function labelOf(db: Database, id: string): string {
	if (id === "cli") return "command line";
	for (const sql of LABELS) {
		const row = db.query<{ label: string }, [string]>(sql).get(id);
		if (row) return row.label;
	}
	return id;
}

export const MEMBER = "SELECT id, name, role, created_at, removed_at, suspended_at, lapsed_at, version FROM members";

/** Removed or not. */
export function anyMember(db: Database, id: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>(`${MEMBER} WHERE id = ?`).get(id) ?? undefined;
}

/** A member who has not been removed. */
export function memberById(db: Database, id: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>(`${MEMBER} WHERE id = ? AND removed_at IS NULL`).get(id) ?? undefined;
}

/** A member who has not been removed. */
export function memberByName(db: Database, name: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>(`${MEMBER} WHERE name = ? AND removed_at IS NULL`).get(name) ?? undefined;
}

export function memberName(db: Database, id: string): string {
	const row = db.query<{ name: string }, [string]>("SELECT name FROM members WHERE id = ?").get(id);
	if (!row) throw new Error("unknown member id");
	return row.name;
}

/**
 * Whoever has, or had, this name, removed or not. A person's name is signed into what their machines vouched for, so
 * it is never given to anyone else.
 */
export function everNamed(db: Database, name: string): MemberRow | undefined {
	return (
		db.query<MemberRow, [string]>(`${MEMBER} WHERE name = ?`).get(name) ??
		db.query<MemberRow, [string]>(`${MEMBER} WHERE id = (SELECT member_id FROM former_names WHERE name = ?)`).get(name) ??
		undefined
	);
}

export function createMember(db: Database, id: string, name: string, now: number): void {
	db.query("INSERT INTO members(id, name, created_at) VALUES(?, ?, ?)").run(id, name, now);
}

/** `wanted`, or the first of `wanted-2`, `wanted-3`, … that is free, cut to fit a name. */
export function freeName(wanted: string, taken: (name: string) => boolean): string {
	let name = wanted;
	for (let n = 2; taken(name); n++) name = `${wanted.slice(0, 23 - String(n).length).replace(/-+$/, "")}-${n}`;
	return name;
}

const PROJECT = "SELECT id, name, hidden, archived_at, version, created_at FROM projects";

/** A project in use: an archived one is, to whoever sends or connects, not there. */
export function projectByName(db: Database, name: string): ProjectRow | undefined {
	return db.query<ProjectRow, [string]>(`${PROJECT} WHERE name = ? AND archived_at IS NULL`).get(name) ?? undefined;
}

export function anyProjectByName(db: Database, name: string): ProjectRow | undefined {
	return db.query<ProjectRow, [string]>(`${PROJECT} WHERE name = ?`).get(name) ?? undefined;
}

export function projectById(db: Database, id: string): ProjectRow | undefined {
	return db.query<ProjectRow, [string]>(`${PROJECT} WHERE id = ?`).get(id) ?? undefined;
}

export function isOnProject(db: Database, memberId: string, projectId: string): boolean {
	return db.query("SELECT 1 FROM access WHERE project_id = ? AND member_id = ?").get(projectId, memberId) !== null;
}

export function shareProject(db: Database, a: string, b: string): boolean {
	return db.query("SELECT 1 FROM access x WHERE x.member_id = ? AND EXISTS(SELECT 1 FROM access y WHERE y.project_id = x.project_id AND y.member_id = ?)").get(a, b) !== null;
}

export function projectMembers(db: Database, projectId: string): { id: string; name: string }[] {
	return db.query<{ id: string; name: string }, [string]>("SELECT m.id, m.name FROM access a JOIN members m ON m.id = a.member_id WHERE a.project_id = ? ORDER BY m.name").all(projectId);
}

/** The ids of the projects a member is on. */
export function accessOf(db: Database, memberId: string): Set<string> {
	return new Set(db.query<{ project_id: string }, [string]>("SELECT project_id FROM access WHERE member_id = ?").all(memberId).map(row => row.project_id));
}

/** Every project in use, by name, read in two queries however many there are. */
export function listProjects(db: Database): ListedProject[] {
	const remotes = new Map<string, string[]>();
	for (const row of db.query<{ project_id: string; repo: string }, []>("SELECT project_id, repo FROM project_remotes ORDER BY project_id, repo").all()) {
		const list = remotes.get(row.project_id);
		if (list) list.push(row.repo);
		else remotes.set(row.project_id, [row.repo]);
	}
	return db
		.query<{ id: string; name: string; hidden: number }, []>("SELECT id, name, hidden FROM projects WHERE archived_at IS NULL ORDER BY name")
		.all()
		.map(row => ({ id: row.id, name: row.name, listed: row.hidden === 0, remotes: remotes.get(row.id) ?? [] }));
}

/** Of the projects a conversation declares, those its person is on and those they only visit, in directory order. */
export function splitProjects(db: Database, memberId: string, declared: readonly string[]): { joined: string[]; visiting: string[] } {
	const joined: string[] = [];
	const visiting: string[] = [];
	const rows = db
		.query<{ name: string; hidden: number; member: number }, [string, string]>(
			`SELECT p.name, p.hidden, EXISTS(SELECT 1 FROM access a WHERE a.project_id = p.id AND a.member_id = ?1) AS member
			 FROM projects p WHERE p.archived_at IS NULL AND p.name IN (SELECT value FROM json_each(?2)) ORDER BY p.name`,
		)
		.all(memberId, JSON.stringify(declared));
	for (const project of rows) {
		if (project.member) joined.push(project.name);
		else if (!project.hidden) visiting.push(project.name);
	}
	return { joined, visiting };
}

export function remotesOf(db: Database, projectId: string): string[] {
	return db.query<{ repo: string }, [string]>("SELECT repo FROM project_remotes WHERE project_id = ? ORDER BY repo").all(projectId).map(row => row.repo);
}

/** The projects a member may know of: every one that is not hidden, and the hidden ones they are on. */
function visible(db: Database, memberId: string, projects: readonly ListedProject[]): ListedProject[] {
	const mine = accessOf(db, memberId);
	return projects.filter(project => project.listed || mine.has(project.id));
}

/**
 * The projects a member may know of. The version rises only when that list changes, so that nobody learns of changes to
 * what they cannot see. It is the time of the change, which stays ahead even of versions given out after a backup.
 */
export function catalogFor(db: Database, memberId: string, now: number, all: readonly ListedProject[] = listProjects(db)): Catalog {
	const projects = visible(db, memberId, all).map(({ name, remotes }) => ({ name, remotes }));
	const hash = sha256(JSON.stringify(projects));
	const last = db.query<{ catalog_version: number; catalog_hash: string | null }, [string]>("SELECT catalog_version, catalog_hash FROM members WHERE id = ?").get(memberId);
	if (last?.catalog_hash === hash) return { version: last.catalog_version, projects };
	const version = Math.max((last?.catalog_version ?? 0) + 1, now);
	db.query("UPDATE members SET catalog_version = ?, catalog_hash = ? WHERE id = ?").run(version, hash, memberId);
	return { version, projects };
}

/** Everything a relay lists, hidden or archived: the largest catalog anyone can be sent. */
export function fullCatalog(db: Database): Catalog {
	const projects = db.query<{ id: string; name: string }, []>("SELECT id, name FROM projects ORDER BY name").all();
	return { version: Number.MAX_SAFE_INTEGER, projects: projects.map(p => ({ name: p.name, remotes: remotesOf(db, p.id) })) };
}

export function ownersFor(db: Database, memberId: string): string[] {
	const owners = new Set<string>();
	for (const project of visible(db, memberId, listProjects(db))) for (const repo of project.remotes) owners.add(ownerOf(repo));
	return [...owners].sort().slice(0, 256);
}

const DEVICE = "SELECT id, member_id, name, key, revoked_at, revoked_why, vouched FROM devices";

export function deviceById(db: Database, id: string): DeviceRow | undefined {
	return db.query<DeviceRow, [string]>(`${DEVICE} WHERE id = ?`).get(id) ?? undefined;
}

export function deviceByKey(db: Database, key: string): DeviceRow | undefined {
	return db.query<DeviceRow, [string]>(`${DEVICE} WHERE key = ?`).get(key) ?? undefined;
}

export function activeDevices(db: Database, memberId: string): DeviceRow[] {
	return db.query<DeviceRow, [string]>(`${DEVICE} WHERE member_id = ? AND revoked_at IS NULL ORDER BY created_at, name`).all(memberId);
}

/** Whether a machine of this member's was ever here. After that a browser's code lets none in: see `strict` below. */
export const hadDevice = (db: Database, memberId: string): boolean => db.query("SELECT 1 FROM devices WHERE member_id = ? LIMIT 1").get(memberId) !== null;

/**
 * Adds a device under a name no device of this member has had, so that a name in the status list or in an address
 * means one machine. A project the member can see keeps its name to itself too, since `bob@web-app.1` next to
 * `bob@web-app` reads wrong. One they cannot see is not asked, or the number would give it away; the dot and number of
 * a conversation address already tell the two apart.
 */
export function createDevice(db: Database, memberId: string, wanted: string, key: string, code: Pick<CodeRow, "made_by" | "via_session">, now: number): DeviceRow {
	const names = db.query<{ name: string }, [string]>("SELECT name FROM devices WHERE member_id = ?").all(memberId);
	const taken = new Set([...names.map(row => row.name), ...visible(db, memberId, listProjects(db)).map(project => project.name)]);
	const name = freeName(wanted, each => taken.has(each));
	// The first, or the only one left, has nobody to vouch for it. A browser session is not enough for the latter:
	// whoever stole one could remove every machine and join their own, which would then be sent the person's mail.
	const strict = code.via_session === 1 && names.length > 0 ? 1 : 0;
	const vouched = !strict && activeDevices(db, memberId).length === 0 ? 1 : 0;
	const id = crypto.randomUUID();
	db.query("INSERT INTO devices(id, member_id, name, key, next_handle, added_by, created_at, vouched, strict) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?)").run(
		id,
		memberId,
		name,
		key,
		code.made_by,
		now,
		vouched,
		strict,
	);
	return { id, member_id: memberId, name, key, revoked_at: null, revoked_why: null, vouched };
}

/**
 * A device counts as the person's own once one that does has signed for its key, or once no other is left (unless it
 * joined with a browser's code). Call after a certificate or a removal; it only ever adds.
 */
export function settleVouched(db: Database, memberId: string): void {
	const mark = db.query(
		`UPDATE devices SET vouched = 1 WHERE member_id = ?1 AND revoked_at IS NULL AND vouched = 0 AND (
			(strict = 0 AND (SELECT count(*) FROM devices WHERE member_id = ?1 AND revoked_at IS NULL) = 1)
			OR EXISTS(SELECT 1 FROM device_certs c JOIN devices s ON s.key = c.by_key
				WHERE c.device_id = devices.id AND s.member_id = ?1 AND s.revoked_at IS NULL AND s.vouched = 1))`,
	);
	// A device just counted may have signed for another.
	while (mark.run(memberId).changes > 0);
}

/**
 * The active devices that joined with a code this one made, or with a code one of those made, and so on. The chain
 * is followed through revoked devices too: what they let in is no more trusted.
 */
export function addedDevices(db: Database, deviceId: string): DeviceRow[] {
	return db
		.query<DeviceRow, [string]>(
			`WITH RECURSIVE added(id) AS (
				SELECT id FROM devices WHERE added_by = ?1 UNION SELECT d.id FROM devices d JOIN added a ON d.added_by = a.id
			) SELECT d.id, d.member_id, d.name, d.key, d.revoked_at, d.revoked_why, d.vouched FROM devices d JOIN added a ON a.id = d.id
			WHERE d.revoked_at IS NULL AND d.id <> ?1 ORDER BY d.created_at, d.rowid`,
		)
		.all(deviceId);
}

export function meshDevices(db: Database, memberId: string): MeshDevice[] {
	const certs = db.query<{ by: string; sig: string }, [string]>(
		`SELECT c.by_key AS by, c.sig FROM device_certs c JOIN devices d ON d.key = c.by_key AND d.revoked_at IS NULL
		 WHERE c.device_id = ? ORDER BY c.created_at, c.by_key`,
	);
	const vouch = db.query<{ vouch_code: string | null; vouch_mac: string | null }, [string]>("SELECT vouch_code, vouch_mac FROM devices WHERE id = ?");
	return activeDevices(db, memberId).map(device => {
		const open = vouch.get(device.id);
		return {
			id: device.id,
			name: device.name,
			key: device.key,
			certs: certs.all(device.id),
			vouch: open?.vouch_code && open.vouch_mac ? { code: open.vouch_code, mac: open.vouch_mac } : undefined,
		};
	});
}

/** `from` is the device that asked for it, or `"session"` for a browser; neither for the relay's command line. */
export function createCode(db: Database, memberId: string, from: { device: string } | "session" | null, now: number, id: string = crypto.randomUUID()): { id: string; secret: string; expires_at: number } {
	const secret = newSecret();
	const expires_at = now + CODE_TTL_MS;
	db.query("INSERT INTO enroll_codes(id, member_id, secret_hash, made_by, created_at, expires_at, via_session) VALUES(?, ?, ?, ?, ?, ?, ?)").run(
		id,
		memberId,
		sha256(secret),
		from === null || from === "session" ? null : from.device,
		now,
		expires_at,
		from === "session" ? 1 : 0,
	);
	return { id, secret, expires_at };
}

export function codeById(db: Database, id: string): CodeRow | undefined {
	return db.query<CodeRow, [string]>("SELECT id, member_id, secret_hash, made_by, expires_at, device_id, via_session FROM enroll_codes WHERE id = ?").get(id) ?? undefined;
}
