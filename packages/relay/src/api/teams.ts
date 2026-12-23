/** Teams: people brought together, and the projects they are on because of it. */
import { ApiError, type TeamDetail } from "@omp-mesh/api";
import { anyMember, labelOf, memberName, projectById } from "../store/directory";
import { actorOf, type Ctx, found, type Handlers, plainName, present, record, repeated, sameVersion } from "./context";
import { accountOf, stateOf } from "./people";

interface TeamRow {
	id: string;
	name: string;
	version: number;
	created_at: number;
}

const TEAM = "SELECT id, name, version, created_at FROM teams";

const teamById = (ctx: Ctx, id: string): TeamRow => found(ctx.db.query<TeamRow, [string]>(`${TEAM} WHERE id = ?`).get(id) ?? undefined, "team");

export function detail(ctx: Ctx, id: string): TeamDetail {
	const team = teamById(ctx, id);
	const by = (actor: string) => labelOf(ctx.db, actor);
	const members = ctx.db
		.query<{ id: string; added_by: string; added_at: number }, [string]>(
			"SELECT t.member_id AS id, t.added_by, t.added_at FROM team_members t JOIN members m ON m.id = t.member_id WHERE t.team_id = ? ORDER BY m.name",
		)
		.all(id)
		.map(row => {
			const member = found(anyMember(ctx.db, row.id), "person");
			return { id: member.id, name: member.name, role: member.role, state: stateOf(member), github: accountOf(ctx, member.id)?.login, by: by(row.added_by), at: row.added_at };
		});
	const projects = ctx.db
		.query<{ id: string; name: string; hidden: number; added_by: string; added_at: number }, [string]>(
			"SELECT p.id, p.name, p.hidden, t.added_by, t.added_at FROM team_projects t JOIN projects p ON p.id = t.project_id WHERE t.team_id = ? ORDER BY p.name",
		)
		.all(id)
		.map(row => ({ id: row.id, name: row.name, hidden: row.hidden === 1, by: by(row.added_by), at: row.added_at }));
	return { ...team, members, projects };
}

/** A name no other team has. */
function freeTeamName(ctx: Ctx, name: string, id: string): void {
	if (ctx.db.query("SELECT 1 FROM teams WHERE name = ? AND id <> ?").get(name, id)) throw new ApiError("name_taken", `there is a team called ${name} already`);
}

export const teams: Handlers<
	| "teams.list"
	| "teams.get"
	| "teams.create"
	| "teams.rename"
	| "teams.delete"
	| "teams.addMember"
	| "teams.removeMember"
	| "teams.addProject"
	| "teams.removeProject"
> = {
	"teams.list": ctx => ({
		items: ctx.db
			.query<TeamRow & { member_count: number; project_count: number }, []>(
				`SELECT t.id, t.name, t.version, t.created_at,
					(SELECT count(*) FROM team_members m WHERE m.team_id = t.id) AS member_count,
					(SELECT count(*) FROM team_projects p WHERE p.team_id = t.id) AS project_count
				 FROM teams t ORDER BY t.name`,
			)
			.all(),
	}),

	"teams.get": (ctx, { team }) => detail(ctx, team),

	"teams.create": (ctx, { id, name }) => {
		ctx.hub.change(now => {
			const taken = ctx.db.query("SELECT 1 FROM teams WHERE id = ?").get(id) !== null;
			if (repeated(ctx, id, { name }, taken)) return;
			plainName(name);
			freeTeamName(ctx, name, id);
			ctx.db.query("INSERT INTO teams(id, name, version, created_at) VALUES(?, ?, 1, ?)").run(id, name, now);
			record(ctx, `team ${name}`);
		});
		return detail(ctx, id);
	},

	"teams.rename": (ctx, { team, name, version }) => {
		ctx.hub.change(() => {
			const row = teamById(ctx, team);
			sameVersion(row, version);
			if (row.name === name) return;
			plainName(name);
			freeTeamName(ctx, name, team);
			ctx.db.query("UPDATE teams SET name = ?, version = version + 1 WHERE id = ?").run(name, team);
			record(ctx, `team ${row.name} → ${name}`);
		});
		return detail(ctx, team);
	},

	"teams.delete": (ctx, { team, version }) => {
		ctx.hub.change(() => {
			const row = teamById(ctx, team);
			sameVersion(row, version);
			ctx.db.query("DELETE FROM teams WHERE id = ?").run(team);
			record(ctx, `team ${row.name}`);
		});
		return {};
	},

	"teams.addMember": (ctx, { team, person }) => {
		ctx.hub.change(now => {
			const { name } = teamById(ctx, team);
			const member = present(ctx, person);
			const added = ctx.db.query("INSERT OR IGNORE INTO team_members(team_id, member_id, added_by, added_at) VALUES(?, ?, ?, ?)").run(team, person, actorOf(ctx.caller), now);
			if (added.changes > 0) record(ctx, `${member.name} → team ${name}`, person);
		});
		return detail(ctx, team);
	},

	"teams.removeMember": (ctx, { team, person, version }) => {
		ctx.hub.change(() => {
			const current = teamById(ctx, team);
			sameVersion(current, version);
			const { name } = current;
			const removed = ctx.db.query("DELETE FROM team_members WHERE team_id = ? AND member_id = ?").run(team, person);
			if (removed.changes === 0) throw new ApiError("not_found", `they are not on team ${name}`);
			record(ctx, `${memberName(ctx.db, person)} → team ${name}`, person);
		});
		return detail(ctx, team);
	},

	"teams.addProject": (ctx, { team, project }) => {
		ctx.hub.change(now => {
			const { name } = teamById(ctx, team);
			const row = found(projectById(ctx.db, project), "project");
			if (row.archived_at !== null) throw new ApiError("conflict", `${row.name} is archived; bring it back first`);
			const added = ctx.db.query("INSERT OR IGNORE INTO team_projects(team_id, project_id, added_by, added_at) VALUES(?, ?, ?, ?)").run(team, project, actorOf(ctx.caller), now);
			if (added.changes > 0) record(ctx, `team ${name} → project ${row.name}`);
		});
		return detail(ctx, team);
	},

	"teams.removeProject": (ctx, { team, project, version }) => {
		ctx.hub.change(() => {
			const current = teamById(ctx, team);
			sameVersion(current, version);
			const { name } = current;
			const row = found(projectById(ctx.db, project), "project");
			const removed = ctx.db.query("DELETE FROM team_projects WHERE team_id = ? AND project_id = ?").run(team, project);
			if (removed.changes === 0) throw new ApiError("not_found", `team ${name} does not have ${row.name}`);
			record(ctx, `team ${name} → project ${row.name}`);
		});
		return detail(ctx, team);
	},
};
