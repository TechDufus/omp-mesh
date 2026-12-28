/**
 * Who signs in with which GitHub account, why that lets them in, and whether any of those reasons still holds. A person
 * without an identity was added by hand and has no such condition.
 */
import type { Database } from "bun:sqlite";
import type { Role, WayIn } from "@omp-mesh/api";

export interface Identity {
	server: string;
	/** The account's numeric id at that server. */
	subject: number;
	member_id: string;
	login: string;
	linked_at: number;
	verified_at: number;
	/** 1 a member of the organization, 0 no longer one, null when it was never a reason. */
	org_member: number | null;
	invited_by: string | null;
	invited_at: number | null;
	ends_day: number | null;
}

/** New people's connections wait when GitHub has not answered for this long. */
export const GITHUB_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const IDENTITY = "SELECT server, subject, member_id, login, linked_at, verified_at, org_member, invited_by, invited_at, ends_day FROM identities";

export function identityOf(db: Database, memberId: string): Identity | undefined {
	return db.query<Identity, [string]>(`${IDENTITY} WHERE member_id = ?`).get(memberId) ?? undefined;
}

export function identityByAccount(db: Database, server: string, subject: number): Identity | undefined {
	return db.query<Identity, [string, number]>(`${IDENTITY} WHERE server = ? AND subject = ?`).get(server, subject) ?? undefined;
}

/** Of people who were not removed. */
export function identities(db: Database, server: string): Identity[] {
	return db.query<Identity, [string]>(`${IDENTITY} WHERE server = ? AND member_id IN (SELECT id FROM members WHERE removed_at IS NULL) ORDER BY login`).all(server);
}

export function addIdentity(db: Database, identity: Identity & { display_name: string | null }): void {
	db.query("INSERT INTO identities(server, subject, member_id, login, display_name, linked_at, verified_at, org_member, invited_by, invited_at, ends_day) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		identity.server,
		identity.subject,
		identity.member_id,
		identity.login,
		identity.display_name,
		identity.linked_at,
		identity.verified_at,
		identity.org_member,
		identity.invited_by,
		identity.invited_at,
		identity.ends_day,
	);
}

export const orgCounts = (who: WayIn): boolean => who !== "invited";
export const invitesCount = (who: WayIn): boolean => who !== "organization";

/** An invitation that has not ended: its last day is the one before `ends_day`. */
export const invitationHolds = (identity: Identity, today: number): boolean => identity.invited_at !== null && (identity.ends_day === null || today < identity.ends_day);

export interface Invitation {
	id: string;
	server: string;
	subject: number;
	login: string;
	/** JSON lists of ids. */
	projects: string;
	teams: string;
	ends_day: number | null;
	invited_by: string;
	invited_at: number;
}

const INVITATION = "SELECT id, server, subject, login, projects, teams, ends_day, invited_by, invited_at FROM invitations";

export function invitationById(db: Database, id: string): Invitation | undefined {
	return db.query<Invitation, [string]>(`${INVITATION} WHERE id = ?`).get(id) ?? undefined;
}

export function invitationFor(db: Database, server: string, subject: number): Invitation | undefined {
	return db.query<Invitation, [string, number]>(`${INVITATION} WHERE server = ? AND subject = ?`).get(server, subject) ?? undefined;
}

export function openInvitations(db: Database, server: string): Invitation[] {
	return db.query<Invitation, [string]>(`${INVITATION} WHERE server = ? ORDER BY login`).all(server);
}

/**
 * Puts a person on the projects and teams an invitation names, those that are still there and in use. `by` is who
 * invited them.
 */
export function grant(db: Database, memberId: string, projects: readonly string[], teams: readonly string[], by: string, now: number): void {
	for (const project of projects) {
		db.query("INSERT OR IGNORE INTO project_members(project_id, member_id, added_by, added_at) SELECT id, ?, ?, ? FROM projects WHERE id = ? AND archived_at IS NULL").run(memberId, by, now, project);
	}
	for (const team of teams) db.query("INSERT OR IGNORE INTO team_members(team_id, member_id, added_by, added_at) SELECT id, ?, ?, ? FROM teams WHERE id = ?").run(team, memberId, by, now);
}

/** Whether a reason that counts under `who` holds. */
export function holds(identity: Identity, who: WayIn, today: number): boolean {
	return (orgCounts(who) && identity.org_member === 1) || (invitesCount(who) && invitationHolds(identity, today));
}

/** Came in by a reason, and none that counts holds any more. */
export function lapses(identity: Identity, who: WayIn, today: number): boolean {
	const conditional = identity.org_member !== null || identity.invited_at !== null;
	return conditional && !holds(identity, who, today);
}

/**
 * Suspends or lets back in as the reasons stand. `last_owner`: they would be suspended, but without them no owner would
 * be left, so they are not. Call inside the change that altered a reason.
 */
export function settle(db: Database, memberId: string, who: WayIn, now: number, today: number): "lapsed" | "lifted" | "last_owner" | undefined {
	const member = db.query<{ role: Role; lapsed_at: number | null; suspended_at: number | null; removed_at: number | null }, [string]>("SELECT role, lapsed_at, suspended_at, removed_at FROM members WHERE id = ?").get(memberId);
	if (!member) return undefined;
	const identity = identityOf(db, memberId);
	const out = identity !== undefined && lapses(identity, who, today);
	if (out === (member.lapsed_at !== null)) return undefined;
	if (out && member.role === "owner" && member.suspended_at === null && member.removed_at === null) {
		const others = db
			.query<{ n: number }, [string]>("SELECT count(*) AS n FROM members WHERE role = 'owner' AND id <> ? AND removed_at IS NULL AND suspended_at IS NULL AND lapsed_at IS NULL")
			.get(memberId);
		if ((others?.n ?? 0) === 0) return "last_owner";
	}
	db.query("UPDATE members SET lapsed_at = ?, version = version + 1 WHERE id = ?").run(out ? now : null, memberId);
	return out ? "lapsed" : "lifted";
}

/**
 * Whether this person's new connections wait: they are here through the organization alone, and GitHub has not answered
 * about it for longer than the grace.
 */
export function waitsForGithub(db: Database, memberId: string, now: number, today: number): boolean {
	return (
		db
			.query(
				`SELECT 1 FROM identities i, github_check c WHERE i.member_id = ?1 AND i.org_member = 1
				 AND (c.invites = 0 OR i.invited_at IS NULL OR i.ends_day <= ?2) AND c.ok_at IS NOT NULL AND c.ok_at <= ?3`,
			)
			.get(memberId, today, now - GITHUB_GRACE_MS) !== null
	);
}
