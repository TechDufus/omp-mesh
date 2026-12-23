/** Projects, their repositories, who is on them and who is there now. */
import { ApiError, type Output, type Project, type Ref } from "@omp-mesh/api";
import { MAX_FRAME_BYTES, parseRepo, repoOf } from "@omp-mesh/protocol";
import { refuseProject } from "../store/deliveries";
import { accessOf, anyMember, anyProjectByName, fullCatalog, isOnProject, memberName, type ProjectRow, projectById, projectMembers, remotesOf } from "../store/directory";
import { actorOf, type Ctx, found, type Handlers, plainName, present, record, repeated, requireFresh, sameVersion, seesAll } from "./context";
import { accountOf, reasonsFor, stateOf } from "./people";

const PROJECT = "SELECT id, name, hidden, archived_at, version, created_at FROM projects";

/** The caller's own projects; a key or the command line is on none. */
const mine = (ctx: Ctx): Set<string> => (ctx.caller.kind === "person" ? accessOf(ctx.db, ctx.caller.member.id) : new Set());

function view(ctx: Ctx, rows: ProjectRow[]): Project[] {
	const on = mine(ctx);
	const all = seesAll(ctx.caller);
	const remotes = new Map<string, string[]>();
	for (const row of ctx.db.query<{ project_id: string; repo: string }, []>("SELECT project_id, repo FROM project_remotes ORDER BY project_id, repo").all()) {
		const list = remotes.get(row.project_id);
		if (list) list.push(row.repo);
		else remotes.set(row.project_id, [row.repo]);
	}
	const people = new Map(
		ctx.db
			.query<{ project_id: string; n: number }, []>("SELECT project_id, count(*) AS n FROM access GROUP BY project_id")
			.all()
			.map(row => [row.project_id, row.n]),
	);
	const teams = new Map<string, Ref[]>();
	for (const row of ctx.db
		.query<{ project_id: string; id: string; name: string }, []>("SELECT p.project_id, t.id, t.name FROM team_projects p JOIN teams t ON t.id = p.team_id ORDER BY t.name")
		.all()) {
		const list = teams.get(row.project_id);
		if (list) list.push({ id: row.id, name: row.name });
		else teams.set(row.project_id, [{ id: row.id, name: row.name }]);
	}
	return rows.map(row => {
		const inside = all || on.has(row.id);
		return {
			id: row.id,
			name: row.name,
			repositories: remotes.get(row.id) ?? [],
			hidden: row.hidden === 1,
			archived: row.archived_at !== null,
			version: row.version,
			created_at: row.created_at,
			mine: on.has(row.id),
			people_count: inside ? (people.get(row.id) ?? 0) : undefined,
			teams: inside ? (teams.get(row.id) ?? []) : undefined,
		};
	});
}

/** A project the caller may know of; one that is hidden from them is like one that does not exist. */
function known(ctx: Ctx, id: string): ProjectRow {
	const row = found(projectById(ctx.db, id), "project");
	if (seesAll(ctx.caller) || mine(ctx).has(row.id) || (row.hidden === 0 && row.archived_at === null)) return row;
	throw new ApiError("not_found", "there is no such project");
}

/** Who is on a project is for those on it, and admins. */
function inside(ctx: Ctx, id: string): ProjectRow {
	const row = known(ctx, id);
	if (!seesAll(ctx.caller) && !mine(ctx).has(row.id)) throw new ApiError("forbidden", "you are not on this project; ask an admin to add you");
	return row;
}

const projectOf = (ctx: Ctx, id: string): Project => view(ctx, [known(ctx, id)])[0];

function repositories(remotes: readonly string[]): string[] {
	return remotes.map(remote => {
		const repo = repoOf(remote) ?? parseRepo(remote);
		if (!repo) throw new ApiError("bad_request", `${remote} names no repository; give a clone URL such as https://github.com/acme/web-app`);
		return repo;
	});
}

function addRemotes(ctx: Ctx, project: string, repos: readonly string[]): number {
	let added = 0;
	for (const repo of repos) added += ctx.db.query("INSERT OR IGNORE INTO project_remotes(project_id, repo) VALUES(?, ?)").run(project, repo).changes;
	const catalog = fullCatalog(ctx.db);
	const frame = JSON.stringify({ t: "catalog", payload: JSON.stringify(catalog), sig: "-".repeat(86) });
	if (catalog.projects.length > 512 || remotesOf(ctx.db, project).length > 256 || Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
		throw new ApiError("conflict", "the list of projects would no longer fit one frame; remove repositories first");
	}
	return added;
}

const covers = (ctx: Ctx, row: ProjectRow): string => `project ${row.name} covers ${remotesOf(ctx.db, row.id).join(", ")}`;

export const projects: Handlers<
	| "projects.list"
	| "projects.get"
	| "projects.access"
	| "projects.presence"
	| "projects.create"
	| "projects.update"
	| "projects.delete"
	| "projects.addRepositories"
	| "projects.removeRepository"
	| "projects.addPerson"
	| "projects.removePerson"
> = {
	"projects.list": ctx => {
		const rows = ctx.db.query<ProjectRow, []>(`${PROJECT} ORDER BY name`).all();
		if (seesAll(ctx.caller)) return { items: view(ctx, rows) };
		const on = mine(ctx);
		return { items: view(ctx, rows.filter(row => row.archived_at === null && (row.hidden === 0 || on.has(row.id)))) };
	},

	"projects.get": (ctx, { project }) => projectOf(ctx, project),

	"projects.access": (ctx, { project }) => {
		inside(ctx, project);
		const items = new Map<string, Output<"projects.access">["items"][number]>();
		for (const { member, reason } of reasonsFor(ctx.db, { project })) {
			let item = items.get(member);
			if (!item) {
				const row = found(anyMember(ctx.db, member), "person");
				items.set(member, (item = { person: { id: row.id, name: row.name, role: row.role, state: stateOf(row), github: accountOf(ctx, row.id)?.login }, reasons: [] }));
			}
			item.reasons.push(reason);
		}
		return { items: [...items.values()].sort((a, b) => a.person.name.localeCompare(b.person.name)) };
	},

	"projects.presence": (ctx, { project }) => {
		const row = inside(ctx, project);
		const remotes = remotesOf(ctx.db, project);
		return {
			items: projectMembers(ctx.db, project).map(person => ({
				person,
				conversations: [...ctx.hub.live.values()]
					.filter(c => c.memberId === person.id && c.vouched && c.declared.includes(row.name))
					.map(c => ({ address: c.address, state: c.conn ? c.state : ("away" as const), issue: c.issue && remotes.includes(c.issue.repo) ? c.issue : undefined })),
			})),
		};
	},

	"projects.create": (ctx, { id, name, repositories: remotes, hidden }) => {
		const repos = repositories(remotes);
		if (repos.length === 0) throw new ApiError("bad_request", "give at least one repository of the project");
		const made = ctx.hub.change(now => {
			if (repeated(ctx, id, { name, repos, hidden }, projectById(ctx.db, id) !== undefined)) return false;
			plainName(name);
			if (anyProjectByName(ctx.db, name)) throw new ApiError("name_taken", `there is a project called ${name} already`);
			const closed = hidden ?? ctx.db.query<{ new_projects_hidden: number }, []>("SELECT new_projects_hidden FROM settings").get()?.new_projects_hidden === 1;
			ctx.db.query("INSERT INTO projects(id, name, hidden, created_at) VALUES(?, ?, ?, ?)").run(id, name, closed ? 1 : 0, now);
			addRemotes(ctx, id, repos);
			record(ctx, `project ${name}`);
			return true;
		});
		if (made) ctx.hub.log(covers(ctx, found(projectById(ctx.db, id), "project")));
		return projectOf(ctx, id);
	},

	"projects.update": (ctx, { project, hidden, archived, version }) => {
		const changed = ctx.hub.change(now => {
			const row = found(projectById(ctx.db, project), "project");
			sameVersion(row, version);
			const hide = hidden === undefined ? row.hidden : hidden ? 1 : 0;
			const archivedAt = archived === undefined ? row.archived_at : archived ? (row.archived_at ?? now) : null;
			if (hide === row.hidden && archivedAt === row.archived_at) return [];
			if ((row.hidden === 1 && hide === 0) || (row.archived_at !== null && archivedAt === null)) requireFresh(ctx);
			ctx.db.query("UPDATE projects SET hidden = ?, archived_at = ?, version = version + 1 WHERE id = ?").run(hide, archivedAt, project);
			record(ctx, `project ${row.name}`);
			const said: string[] = [];
			if (hide !== row.hidden) said.push(`${row.name} is ${hide ? "hidden from whoever is not on it" : "listed for everyone on the relay"}`);
			if (archivedAt !== row.archived_at) said.push(`${row.name} is ${archivedAt === null ? "in use again" : "archived"}`);
			return said;
		});
		for (const line of changed) ctx.hub.log(`project ${line}`);
		return projectOf(ctx, project);
	},

	"projects.delete": (ctx, { project, version }) => {
		const row = found(projectById(ctx.db, project), "project");
		sameVersion(row, version);
		// First, so that whoever sent something for it hears before the record goes.
		ctx.hub.commit(fx => refuseProject(ctx.db, fx, project));
		ctx.hub.change(() => {
			ctx.db.query("DELETE FROM envelopes WHERE id IN (SELECT envelope_id FROM deliveries WHERE project_id = ?)").run(project);
			ctx.db.query("DELETE FROM projects WHERE id = ?").run(project);
			record(ctx, `project ${row.name}`);
		});
		ctx.hub.log(`removed project ${row.name}`);
		return {};
	},

	"projects.addRepositories": (ctx, { project, repositories: remotes }) => {
		const repos = repositories(remotes);
		const added = ctx.hub.change(() => {
			const row = found(projectById(ctx.db, project), "project");
			const added = addRemotes(ctx, project, repos);
			if (added > 0) record(ctx, `project ${row.name}`);
			return added;
		});
		if (added > 0) ctx.hub.log(covers(ctx, found(projectById(ctx.db, project), "project")));
		return projectOf(ctx, project);
	},

	"projects.removeRepository": (ctx, { project, repository, version }) => {
		const [repo] = repositories([repository]);
		const name = ctx.hub.change(() => {
			const row = found(projectById(ctx.db, project), "project");
			sameVersion(row, version);
			const removed = ctx.db.query("DELETE FROM project_remotes WHERE project_id = ? AND repo = ?").run(project, repo);
			if (removed.changes === 0) throw new ApiError("not_found", `${row.name} does not list ${repo}`);
			record(ctx, `project ${row.name}`);
			return row.name;
		});
		ctx.hub.log(`removed ${repo} from project ${name}`);
		return projectOf(ctx, project);
	},

	"projects.addPerson": (ctx, { project, person }) => {
		ctx.hub.change(now => {
			const row = found(projectById(ctx.db, project), "project");
			if (row.archived_at !== null) throw new ApiError("conflict", `${row.name} is archived; bring it back first`);
			const member = present(ctx, person);
			const added = ctx.db.query("INSERT OR IGNORE INTO project_members(project_id, member_id, added_by, added_at) VALUES(?, ?, ?, ?)").run(project, person, actorOf(ctx.caller), now);
			if (added.changes > 0) record(ctx, `${member.name} → project ${row.name}`, person);
		});
		return {};
	},

	"projects.removePerson": (ctx, { project, person, version }) => {
		ctx.hub.change(() => {
			const row = found(projectById(ctx.db, project), "project");
			sameVersion(row, version);
			const removed = ctx.db.query("DELETE FROM project_members WHERE project_id = ? AND member_id = ?").run(project, person);
			const name = memberName(ctx.db, found(anyMember(ctx.db, person), "person").id);
			if (removed.changes === 0) {
				throw new ApiError("not_found", isOnProject(ctx.db, person, project) ? `${name} is on ${row.name} through a team only; take them or ${row.name} off the team` : `${name} is not on ${row.name}`);
			}
			record(ctx, `${name} → project ${row.name}`, person);
		});
		return { remains: reasonsFor(ctx.db, { member: person, project }).map(each => each.reason) };
	},
};
