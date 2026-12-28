/** What a change of the directory did, read from the directory before and after it. {@link Hub.change} acts on it. */
import type { Database } from "bun:sqlite";
import { ROLES, type Role } from "@omp-mesh/api";
import type { PersonMark } from "./store/backup";
import { listProjects } from "./store/directory";

export interface Snapshot {
	/** `project member`, of effective access. */
	access: Set<string>;
	/** Projects in use. `shape` is everything a catalog says of one. */
	projects: Map<string, { name: string; listed: boolean; shape: string }>;
	/** `lapsed`: no reason to be here holds. */
	people: Map<string, PersonMark & { lapsed: boolean; login: string | null; display_name: string | null }>;
}

export interface Change {
	/** Pairs of project and member that had access and no longer have. */
	lost: [project: string, member: string][];
	/** Members whose access, or whose hidden projects, changed. */
	members: Set<string>;
	/** Names of projects whose people or repositories changed. */
	projects: string[];
	/** A project everyone sees changed, so anyone's catalog may have. */
	everybody: boolean;
	/** Members who were in use and are now suspended or removed. */
	out: string[];
	/** Members who answered for service keys and no longer may. */
	demoted: string[];
	/** Members whose role, suspension or removal changed: how they stand now, and whether it took something away. */
	changed: Map<string, { mark: PersonMark; less: boolean }>;
}

export function snapshot(db: Database): Snapshot {
	const access = db.query<{ project_id: string; member_id: string }, []>("SELECT project_id, member_id FROM access").all();
	const people = db
		.query<{ id: string; role: Role; suspended_at: number | null; removed_at: number | null; lapsed_at: number | null; login: string | null; display_name: string | null }, []>(
			`SELECT m.id, m.role, m.suspended_at, m.removed_at, m.lapsed_at, i.login, i.display_name
			 FROM members m LEFT JOIN identities i ON i.member_id = m.id`,
		)
		.all();
	return {
		access: new Set(access.map(row => `${row.project_id} ${row.member_id}`)),
		projects: new Map(listProjects(db).map(p => [p.id, { name: p.name, listed: p.listed, shape: JSON.stringify([p.name, p.listed, p.remotes]) }])),
		people: new Map(people.map(row => [row.id, { role: row.role, suspended: row.suspended_at !== null, removed: row.removed_at !== null, lapsed: row.lapsed_at !== null, login: row.login, display_name: row.display_name }])),
	};
}

export function compare(before: Snapshot, after: Snapshot): Change {
	const lost: Change["lost"] = [];
	const members = new Set<string>();
	const projects = new Set<string>();
	let everybody = false;
	const touched = (project: string, member: string): void => {
		members.add(member);
		const name = (after.projects.get(project) ?? before.projects.get(project))?.name;
		if (name !== undefined) projects.add(name);
	};
	for (const pair of before.access) {
		if (after.access.has(pair)) continue;
		const [project, member] = pair.split(" ");
		lost.push([project, member]);
		touched(project, member);
	}
	for (const pair of after.access) {
		if (before.access.has(pair)) continue;
		const [project, member] = pair.split(" ");
		touched(project, member);
	}

	const reshaped = new Set<string>();
	for (const id of new Set([...before.projects.keys(), ...after.projects.keys()])) {
		const was = before.projects.get(id);
		const is = after.projects.get(id);
		if (was?.shape === is?.shape) continue;
		reshaped.add(id);
		for (const each of [was, is]) if (each) projects.add(each.name);
		if (was?.listed || is?.listed) everybody = true;
	}
	if (reshaped.size > 0) {
		for (const pairs of [before.access, after.access]) {
			for (const pair of pairs) {
				const [project, member] = pair.split(" ");
				if (reshaped.has(project)) members.add(member);
			}
		}
	}

	const profiles = new Set<string>();
	const out: string[] = [];
	const demoted: string[] = [];
	const changed: Change["changed"] = new Map();
	const inUse = (mark: PersonMark & { lapsed: boolean }) => !mark.suspended && !mark.removed && !mark.lapsed;
	for (const [id, is] of after.people) {
		const was = before.people.get(id);
		if (was && (was.login !== is.login || was.display_name !== is.display_name)) profiles.add(id);
		if (!was || (is.role === was.role && is.suspended === was.suspended && is.removed === was.removed && is.lapsed === was.lapsed)) continue;
		if (inUse(was) && !inUse(is)) out.push(id);
		if (inUse(was) && was.role !== "member" && !(inUse(is) && is.role !== "member")) demoted.push(id);
		// Roles are listed from the least. Why somebody lapsed is kept with their account, not in the mark.
		const mark = { role: is.role, suspended: is.suspended, removed: is.removed };
		changed.set(id, { mark, less: ROLES.indexOf(is.role) < ROLES.indexOf(was.role) || is.suspended !== was.suspended || is.removed !== was.removed });
	}
	// A new label changes presence only, not access, catalogs or revocation records.
	if (profiles.size) {
		for (const pair of after.access) {
			const [project, member] = pair.split(" ");
			if (profiles.has(member)) projects.add(after.projects.get(project)!.name);
		}
	}
	return { lost, members, projects: [...projects], everybody, out, demoted, changed };
}
