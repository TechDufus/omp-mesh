import type { Database } from "bun:sqlite";
import { type Catalog, CODE_TTL_MS, type MeshDevice, newSecret, ownerOf, sha256 } from "@omp-mesh/protocol";

export interface MemberRow {
	id: string;
	name: string;
	removed_at: number | null;
}

export interface ProjectRow {
	id: string;
	name: string;
	hidden: number;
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
}

/** A member's devices are listed with every certificate, and the list has to fit one frame. */
export const MAX_DEVICES_PER_MEMBER = 16;

export function audit(db: Database, now: number, actor: string, action: string, subject: string): void {
	db.query("INSERT INTO audit(at, actor, action, subject) VALUES(?, ?, ?, ?)").run(now, actor, action, subject);
}

/** A member who has not been removed. */
export function memberByName(db: Database, name: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>("SELECT id, name, removed_at FROM members WHERE name = ? AND removed_at IS NULL").get(name) ?? undefined;
}

/** A member who has not been removed. */
export function memberById(db: Database, id: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>("SELECT id, name, removed_at FROM members WHERE id = ? AND removed_at IS NULL").get(id) ?? undefined;
}

export function memberName(db: Database, id: string): string {
	const row = db.query<{ name: string }, [string]>("SELECT name FROM members WHERE id = ?").get(id);
	if (!row) throw new Error("unknown member id");
	return row.name;
}

/**
 * Whoever ever had this name, removed or not. A person's name is signed into what their machines vouched for, so it is
 * never given to anyone else.
 */
export function everNamed(db: Database, name: string): MemberRow | undefined {
	return db.query<MemberRow, [string]>("SELECT id, name, removed_at FROM members WHERE name = ?").get(name) ?? undefined;
}

export function createMember(db: Database, name: string, now: number): MemberRow {
	const id = crypto.randomUUID();
	db.query("INSERT INTO members(id, name, created_at) VALUES(?, ?, ?)").run(id, name, now);
	return { id, name, removed_at: null };
}

/** `wanted`, or the first of `wanted-2`, `wanted-3`, … that is free, cut to fit a name. */
export function freeName(wanted: string, taken: (name: string) => boolean): string {
	let name = wanted;
	for (let n = 2; taken(name); n++) name = `${wanted.slice(0, 23 - String(n).length).replace(/-+$/, "")}-${n}`;
	return name;
}

export function projectByName(db: Database, name: string): ProjectRow | undefined {
	return db.query<ProjectRow, [string]>("SELECT id, name, hidden FROM projects WHERE name = ?").get(name) ?? undefined;
}

export function isOnProject(db: Database, memberId: string, projectId: string): boolean {
	return db.query("SELECT 1 FROM project_members WHERE member_id = ? AND project_id = ?").get(memberId, projectId) !== null;
}

export function shareProject(db: Database, a: string, b: string): boolean {
	return db.query("SELECT 1 FROM project_members x JOIN project_members y ON x.project_id = y.project_id WHERE x.member_id = ? AND y.member_id = ?").get(a, b) !== null;
}

export function projectMembers(db: Database, projectId: string): { id: string; name: string }[] {
	return db.query<{ id: string; name: string }, [string]>("SELECT m.id, m.name FROM project_members p JOIN members m ON m.id = p.member_id WHERE p.project_id = ? AND m.removed_at IS NULL ORDER BY m.name").all(projectId);
}

/** The projects a member may know of: every one that is not hidden, and the hidden ones they are on. */
function visibleProjects(db: Database, memberId: string | null): (ProjectRow & { member: number })[] {
	return db
		.query<ProjectRow & { member: number }, [string | null]>(
			`SELECT p.id, p.name, p.hidden, pm.member_id IS NOT NULL AS member FROM projects p
			 LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.member_id = ?1
			 WHERE p.hidden = 0 OR pm.member_id IS NOT NULL ORDER BY p.name`,
		)
		.all(memberId);
}

/** Of the projects a conversation declares, those its person is on and those they only visit, in directory order. */
export function splitProjects(db: Database, memberId: string, declared: readonly string[]): { joined: string[]; visiting: string[] } {
	const joined: string[] = [];
	const visiting: string[] = [];
	for (const project of visibleProjects(db, memberId)) {
		if (declared.includes(project.name)) (project.member ? joined : visiting).push(project.name);
	}
	return { joined, visiting };
}

export function remotesOf(db: Database, projectId: string): string[] {
	return db.query<{ repo: string }, [string]>("SELECT repo FROM project_remotes WHERE project_id = ? ORDER BY repo").all(projectId).map(row => row.repo);
}

function listed(db: Database, memberId: string): Catalog["projects"] {
	return visibleProjects(db, memberId).map(p => ({ name: p.name, remotes: remotesOf(db, p.id) }));
}

/**
 * The projects a member may know of. The version rises only when that list changes, so that nobody learns of changes to
 * what they cannot see. It is the time of the change, which stays ahead even of versions given out after a backup.
 */
export function catalogFor(db: Database, memberId: string, now: number): Catalog {
	const projects = listed(db, memberId);
	const hash = sha256(JSON.stringify(projects));
	const last = db.query<{ catalog_version: number; catalog_hash: string | null }, [string]>("SELECT catalog_version, catalog_hash FROM members WHERE id = ?").get(memberId);
	if (last?.catalog_hash === hash) return { version: last.catalog_version, projects };
	const version = Math.max((last?.catalog_version ?? 0) + 1, now);
	db.query("UPDATE members SET catalog_version = ?, catalog_hash = ? WHERE id = ?").run(version, hash, memberId);
	return { version, projects };
}

/** Everything a relay lists, hidden or not: the largest catalog anyone can be sent. */
export function fullCatalog(db: Database): Catalog {
	const projects = db.query<ProjectRow, []>("SELECT id, name, hidden FROM projects ORDER BY name").all();
	return { version: Number.MAX_SAFE_INTEGER, projects: projects.map(p => ({ name: p.name, remotes: remotesOf(db, p.id) })) };
}

export function ownersFor(db: Database, memberId: string): string[] {
	const owners = new Set<string>();
	for (const project of listed(db, memberId)) for (const repo of project.remotes) owners.add(ownerOf(repo));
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

/**
 * Adds a device under a name no device of this member has had, so that a name in the status list or in an address
 * means one machine. A project the member can see keeps its name to itself too, since `bob@web-app.1` next to
 * `bob@web-app` reads wrong. One they cannot see is not asked, or the number would give it away; the dot and number of
 * a conversation address already tell the two apart.
 */
export function createDevice(db: Database, memberId: string, wanted: string, key: string, addedBy: string | null, now: number): DeviceRow {
	const taken = new Set([
		...db.query<{ name: string }, [string]>("SELECT name FROM devices WHERE member_id = ?").all(memberId).map(row => row.name),
		...visibleProjects(db, memberId).map(project => project.name),
	]);
	const name = freeName(wanted, each => taken.has(each));
	// The first, or the only one left, has nobody to vouch for it.
	const vouched = activeDevices(db, memberId).length === 0 ? 1 : 0;
	const id = crypto.randomUUID();
	db.query("INSERT INTO devices(id, member_id, name, key, next_handle, added_by, created_at, vouched) VALUES(?, ?, ?, ?, 1, ?, ?, ?)").run(id, memberId, name, key, addedBy, now, vouched);
	return { id, member_id: memberId, name, key, revoked_at: null, revoked_why: null, vouched };
}

/**
 * A device counts as the person's own once one that does has signed for its key, or once no other is left. Call after
 * a certificate or a removal; it only ever adds.
 */
export function settleVouched(db: Database, memberId: string): void {
	const mark = db.query(
		`UPDATE devices SET vouched = 1 WHERE member_id = ?1 AND revoked_at IS NULL AND vouched = 0 AND (
			(SELECT count(*) FROM devices WHERE member_id = ?1 AND revoked_at IS NULL) = 1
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

export function createCode(db: Database, memberId: string, madeBy: string | null, now: number): { id: string; secret: string } {
	const id = crypto.randomUUID();
	const secret = newSecret();
	db.query("INSERT INTO enroll_codes(id, member_id, secret_hash, made_by, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?)").run(id, memberId, sha256(secret), madeBy, now, now + CODE_TTL_MS);
	return { id, secret };
}

export function codeById(db: Database, id: string): CodeRow | undefined {
	return db.query<CodeRow, [string]>("SELECT id, member_id, secret_hash, made_by, expires_at, device_id FROM enroll_codes WHERE id = ?").get(id) ?? undefined;
}
