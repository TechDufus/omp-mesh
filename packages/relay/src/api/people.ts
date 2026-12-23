/** People, their roles and suspension, and why each is on a project. */
import type { Database } from "bun:sqlite";
import { ApiError, type GithubAccount, type Person, type Reason, type Ref } from "@omp-mesh/api";
import { dateOf } from "../store/days";
import { activeDevices, anyMember, createMember, everNamed, freeName, labelOf, MEMBER, type MemberRow } from "../store/directory";
import { type Identity, identityOf, invitationHolds } from "../store/identities";
import { actorOf, type Ctx, found, type Handlers, plainName, present, record, repeated, requireFresh, sameVersion } from "./context";
import { machinesWhere } from "./machines";

export const stateOf = (member: { removed_at: number | null; suspended_at: number | null; lapsed_at: number | null }): Person["state"] =>
	member.removed_at !== null ? "removed" : member.suspended_at !== null || member.lapsed_at !== null ? "suspended" : "active";

/** The linked account as the console shows it. */
function accountView(ctx: Ctx, identity: Identity): GithubAccount {
	return {
		login: identity.login,
		account: identity.subject,
		linked_at: identity.linked_at,
		organization: identity.org_member === null ? undefined : identity.org_member === 1,
		invitation:
			identity.invited_at === null
				? undefined
				: { ends: identity.ends_day === null ? undefined : dateOf(identity.ends_day), by: identity.invited_by === null ? undefined : labelOf(ctx.db, identity.invited_by), at: identity.invited_at },
	};
}

/** The GitHub account a person signs in with on the server this relay uses now. */
export function accountOf(ctx: Ctx, memberId: string): GithubAccount | undefined {
	const identity = identityOf(ctx.db, memberId);
	return identity && identity.server === ctx.github.server ? accountView(ctx, identity) : undefined;
}

/** Each reason that keeps a person out. */
function suspendedFor(ctx: Ctx, member: MemberRow, identity: Identity | undefined): Person["suspended_for"] {
	const reasons: Person["suspended_for"] = member.suspended_at === null ? [] : ["admin"];
	if (member.lapsed_at === null || !identity) return reasons;
	if (identity.org_member === 0) reasons.push("not_in_org");
	if (identity.invited_at !== null && !invitationHolds(identity, ctx.hub.meter.day())) reasons.push("invite_ended");
	return reasons;
}

function view(ctx: Ctx, members: MemberRow[]): Person[] {
	const machines = new Map(
		ctx.db
			.query<{ member_id: string; n: number }, []>("SELECT member_id, count(*) AS n FROM devices WHERE revoked_at IS NULL GROUP BY member_id")
			.all()
			.map(row => [row.member_id, row.n]),
	);
	const online = new Set<string>();
	for (const conversation of ctx.hub.live.values()) if (conversation.conn) online.add(conversation.memberId);
	return members.map(m => {
		const identity = identityOf(ctx.db, m.id);
		return {
			id: m.id,
			name: m.name,
			role: m.role,
			state: stateOf(m),
			version: m.version,
			created_at: m.created_at,
			machine_count: machines.get(m.id) ?? 0,
			online: online.has(m.id),
			suspended_for: suspendedFor(ctx, m, identity),
			github: identity && identity.server === ctx.github.server ? accountView(ctx, identity) : undefined,
		};
	});
}

export const personOf = (ctx: Ctx, id: string): Person => view(ctx, [found(anyMember(ctx.db, id), "person")])[0];

interface ReasonRow {
	member_id: string;
	project_id: string;
	project: string;
	team_id: string | null;
	team: string | null;
	added_by: string | null;
	added_at: number | null;
}

/** Each way somebody is on a project now: their own membership, and every team of theirs that has it. */
export function reasonsFor(db: Database, of: { member?: string; project?: string }): { member: string; project: Ref; reason: Reason }[] {
	const rows = db
		.query<ReasonRow, [string | null, string | null]>(
			`SELECT x.member_id, p.id AS project_id, p.name AS project, NULL AS team_id, NULL AS team, x.added_by, x.added_at
				FROM project_members x JOIN projects p ON p.id = x.project_id
				WHERE (?1 IS NULL OR x.member_id = ?1) AND (?2 IS NULL OR x.project_id = ?2)
					AND EXISTS(SELECT 1 FROM access a WHERE a.project_id = x.project_id AND a.member_id = x.member_id)
			UNION ALL
			SELECT y.member_id, p.id, p.name, t.id, t.name, y.added_by, y.added_at
				FROM team_projects x JOIN team_members y ON y.team_id = x.team_id JOIN teams t ON t.id = x.team_id JOIN projects p ON p.id = x.project_id
				WHERE (?1 IS NULL OR y.member_id = ?1) AND (?2 IS NULL OR x.project_id = ?2)
					AND EXISTS(SELECT 1 FROM access a WHERE a.project_id = x.project_id AND a.member_id = y.member_id)
			ORDER BY project, team`,
		)
		.all(of.member ?? null, of.project ?? null);
	const labels = new Map<string, string>();
	const label = (actor: string) => {
		let found = labels.get(actor);
		if (found === undefined) labels.set(actor, (found = labelOf(db, actor)));
		return found;
	};
	return rows.map(row => ({
		member: row.member_id,
		project: { id: row.project_id, name: row.project },
		reason: {
			via: row.team_id === null ? "direct" : "team",
			team: row.team_id !== null && row.team !== null ? { id: row.team_id, name: row.team } : undefined,
			by: row.added_by === null ? undefined : label(row.added_by),
			at: row.added_at ?? undefined,
		},
	}));
}

export function accessItems(db: Database, memberId: string): { project: Ref; reasons: Reason[] }[] {
	const projects = new Map<string, { project: Ref; reasons: Reason[] }>();
	for (const { project, reason } of reasonsFor(db, { member: memberId })) {
		const item = projects.get(project.id);
		if (item) item.reasons.push(reason);
		else projects.set(project.id, { project, reasons: [reason] });
	}
	return [...projects.values()];
}

/** Without an owner nobody could manage the relay from the console; only its command line could. */
function keepAnOwner(db: Database, member: MemberRow): void {
	if (member.role !== "owner" || stateOf(member) !== "active") return;
	const owners = db.query<{ n: number }, []>("SELECT count(*) AS n FROM members WHERE role = 'owner' AND removed_at IS NULL AND suspended_at IS NULL AND lapsed_at IS NULL").get();
	if ((owners?.n ?? 0) <= 1) throw new ApiError("last_owner", `${member.name} is the only owner; make somebody else an owner first`);
}

/** A change of one person, under the version the caller saw. */
function change(ctx: Ctx, id: string, version: number, work: (member: MemberRow, now: number) => void): Person {
	ctx.hub.change(now => {
		const member = found(anyMember(ctx.db, id), "person");
		sameVersion(member, version);
		work(member, now);
	});
	return personOf(ctx, id);
}

export const people: Handlers<
	| "people.list"
	| "people.get"
	| "people.create"
	| "people.rename"
	| "people.setRole"
	| "people.suspend"
	| "people.unsuspend"
	| "people.remove"
	| "people.restore"
	| "people.access"
	| "people.machines"
> = {
	"people.list": ctx => ({
		items: view(ctx, ctx.db.query<MemberRow, []>(`${MEMBER} ORDER BY name`).all()),
	}),

	"people.get": (ctx, { person }) => ({
		...personOf(ctx, person),
		teams: ctx.db.query<Ref, [string]>("SELECT t.id, t.name FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.member_id = ? ORDER BY t.name").all(person),
	}),

	"people.create": (ctx, { id, name }) => {
		ctx.hub.change(now => {
			if (repeated(ctx, id, { name }, anyMember(ctx.db, id) !== undefined)) return;
			plainName(name);
			if (everNamed(ctx.db, name)) {
				const free = freeName(name, each => everNamed(ctx.db, each) !== undefined);
				throw new ApiError("name_taken", `somebody has or had the name ${name}, and names are never given out twice; ${free} is free`);
			}
			createMember(ctx.db, id, name, now);
			record(ctx, name, id);
		});
		return personOf(ctx, id);
	},

	"people.rename": (ctx, { person, name, version }) =>
		change(ctx, person, version, () => {
			const member = present(ctx, person);
			if (member.name === name) return;
			plainName(name);
			if (activeDevices(ctx.db, person).length > 0) {
				throw new ApiError("conflict", `${member.name} has machines, which signed that name; remove them first`);
			}
			const holder = everNamed(ctx.db, name);
			if (holder && holder.id !== person) throw new ApiError("name_taken", `somebody has or had the name ${name}; names are never given out twice`);
			ctx.db.query("DELETE FROM former_names WHERE name = ?").run(name);
			ctx.db.query("INSERT INTO former_names(name, member_id) VALUES(?, ?)").run(member.name, person);
			ctx.db.query("UPDATE members SET name = ?, version = version + 1, catalog_hash = NULL WHERE id = ?").run(name, person);
			record(ctx, `${member.name} → ${name}`, person);
		}),

	"people.setRole": (ctx, { person, role, version }) => {
		const changed = change(ctx, person, version, () => {
			const member = present(ctx, person);
			if (member.role === role) return;
			if (role === "owner" || member.role === "member") requireFresh(ctx);
			if (role !== "owner") keepAnOwner(ctx.db, member);
			ctx.db.query("UPDATE members SET role = ?, version = version + 1 WHERE id = ?").run(role, person);
			record(ctx, `${member.name} → ${role}`, person);
		});
		ctx.hub.log(`${changed.name} is ${role === "member" ? "a member" : `an ${role}`}`);
		return changed;
	},

	"people.suspend": (ctx, { person, version }) => {
		const changed = change(ctx, person, version, (_, now) => {
			const member = present(ctx, person);
			if (member.suspended_at !== null) return;
			keepAnOwner(ctx.db, member);
			ctx.db.query("UPDATE members SET suspended_at = ?, version = version + 1 WHERE id = ?").run(now, person);
			record(ctx, member.name, person);
		});
		ctx.hub.log(`${changed.name} is suspended`);
		return changed;
	},

	"people.unsuspend": (ctx, { person, version }) => {
		const changed = change(ctx, person, version, () => {
			const member = present(ctx, person);
			if (member.suspended_at === null) {
				if (member.lapsed_at !== null) {
					throw new ApiError("conflict", `no admin suspended ${member.name}; they come back when GitHub says they are a member again, or when their invitation is extended`);
				}
				return;
			}
			ctx.db.query("UPDATE members SET suspended_at = NULL, version = version + 1 WHERE id = ?").run(person);
			record(ctx, member.name, person);
		});
		ctx.hub.log(`${changed.name} is no longer suspended`);
		return changed;
	},

	"people.remove": (ctx, { person, version }) => {
		const member = present(ctx, person);
		sameVersion(member, version);
		keepAnOwner(ctx.db, member);
		// First: it gives back what those devices had taken, which then is refused with the rest. That raises the version
		// just compared, and nothing runs in between.
		for (const device of activeDevices(ctx.db, person)) ctx.hub.revoke(device.id, actorOf(ctx.caller), "removed", true);
		ctx.hub.change(now => {
			ctx.db.query("DELETE FROM project_members WHERE member_id = ?").run(person);
			ctx.db.query("DELETE FROM team_members WHERE member_id = ?").run(person);
			// Given anew, not remembered, should they come back.
			for (const { credential_id } of ctx.db.query<{ credential_id: string }, [string]>("DELETE FROM passkeys WHERE member_id = ? RETURNING credential_id").all(person)) {
				ctx.hub.forgetPasskey(credential_id);
			}
			ctx.db.query("UPDATE members SET removed_at = ?, version = version + 1 WHERE id = ?").run(now, person);
			record(ctx, member.name, person);
		});
		ctx.hub.log(`removed ${member.name} and revoked their devices`);
		return personOf(ctx, person);
	},

	"people.restore": (ctx, { person, version }) => {
		const changed = change(ctx, person, version, () => {
			const member = found(anyMember(ctx.db, person), "person");
			if (member.removed_at === null) throw new ApiError("conflict", `${member.name} was not removed`);
			// Rights are given anew, not remembered.
			ctx.db.query("UPDATE members SET removed_at = NULL, role = 'member', version = version + 1 WHERE id = ?").run(person);
			record(ctx, member.name, person);
		});
		ctx.hub.log(`${changed.name} is a member again`);
		return changed;
	},

	"people.access": (ctx, { person }) => {
		found(anyMember(ctx.db, person), "person");
		return { items: accessItems(ctx.db, person) };
	},

	"people.machines": (ctx, { person }) => {
		found(anyMember(ctx.db, person), "person");
		return { items: machinesWhere(ctx, "d.member_id = ?", person) };
	},
};
