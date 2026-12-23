/** Sign-in with GitHub as operations: setting it up, inviting accounts, linking them, and the visits they start. */
import { ApiError, type Input, type Invitation, type Ref } from "@omp-mesh/api";
import { toName } from "@omp-mesh/protocol";
import { dateOf, dayOfDate } from "../store/days";
import { anyMember, labelOf, type MemberRow, projectById } from "../store/directory";
import { grant, identityByAccount, identityOf, type Invitation as InvitationRow, invitationById, invitationFor, invitesCount, openInvitations, orgCounts, settle } from "../store/identities";
import { actorOf, type Ctx, found, guardTarget, type Handlers, present, record, repeated, sameVersion, signedIn } from "./context";
import { personOf, stateOf } from "./people";

/** Who is signing out of a browser: the CLI and keys have no visit to GitHub to make. */
const browser = (ctx: Ctx): { member: string; session: string; name: string } => {
	const { member, session } = signedIn(ctx);
	return { member: member.id, session: session.hash, name: member.name };
};

const by = (ctx: Ctx) => ({ actor: actorOf(ctx.caller), address: ctx.caller.kind === "cli" ? undefined : ctx.caller.address });

/** The day an invitation ends on, which has to be ahead. */
function endDay(ctx: Ctx, date: string | undefined): number | null {
	if (date === undefined) return null;
	const day = dayOfDate(date);
	if (day === undefined) throw new ApiError("bad_request", `${date} is not a date`);
	if (day <= ctx.hub.meter.day()) throw new ApiError("bad_request", `access ends at the start of the day named, so name one after today`);
	return day;
}

function view(ctx: Ctx, row: InvitationRow): Invitation {
	const refs = (table: "projects" | "teams", ids: string): Ref[] =>
		ctx.db.query<Ref, [string]>(`SELECT id, name FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY name`).all(ids);
	return {
		id: row.id,
		login: row.login,
		account: row.subject,
		projects: refs("projects", row.projects),
		teams: refs("teams", row.teams),
		ends: row.ends_day === null ? undefined : dateOf(row.ends_day),
		by: labelOf(ctx.db, row.invited_by),
		at: row.invited_at,
	};
}

/** The relay's address, as somebody else would open it. */
function link(ctx: Ctx): string {
	const url = ctx.publicUrl ?? ctx.github.callbacks[0]?.replace(/\/github\/callback$/, "");
	if (!url) throw new ApiError("conflict", "the relay does not know the address people reach it at; start it with `--public-url`");
	return url;
}

/** Projects and teams an invitation may name, and what a key needs to name them. */
function places(ctx: Ctx, input: Input<"invitations.create">): { projects: string[]; teams: string[] } {
	const projects = [...new Set(input.projects ?? [])];
	const teams = [...new Set(input.teams ?? [])];
	const { caller } = ctx;
	for (const [ids, scope] of [
		[projects, "projects:write"],
		[teams, "teams:write"],
	] as const) {
		if (ids.length > 0 && caller.kind === "key" && !caller.scopes.includes(scope)) throw new ApiError("forbidden", `the key lacks the scope ${scope}`);
	}
	for (const id of projects) {
		const project = found(projectById(ctx.db, id), "project");
		if (project.archived_at !== null) throw new ApiError("conflict", `${project.name} is archived; bring it back first`);
	}
	for (const id of teams) found(ctx.db.query("SELECT 1 FROM teams WHERE id = ?").get(id) ?? undefined, "team");
	return { projects, teams };
}

export const github: Handlers<
	| "session.options"
	| "session.github"
	| "session.visit"
	| "me.linkGithub"
	| "people.linkGithub"
	| "people.unlinkGithub"
	| "people.setInvitationEnd"
	| "invitations.list"
	| "invitations.lookup"
	| "invitations.create"
	| "invitations.withdraw"
	| "github.get"
	| "github.setup"
	| "github.configure"
	| "github.update"
	| "github.check"
	| "github.disconnect"
> = {
	"session.options": ctx => ctx.github.options(),

	"session.visit": ctx => ctx.github.tell(ctx.visit),

	"session.github": (ctx, { back }) => {
		const { url, cookie } = ctx.github.authorize(ctx.origin, back);
		ctx.flow = cookie;
		return { url };
	},

	"me.linkGithub": (ctx, { back }) => {
		const { member, session } = browser(ctx);
		const { url, cookie } = ctx.github.authorize(ctx.origin, back ?? "#/me", { member, session });
		ctx.flow = cookie;
		return { url };
	},

	"people.linkGithub": async (ctx, { person, login, account: confirmed, version }) => {
		sameVersion(present(ctx, person), version);
		const account = await ctx.github.lookup(login);
		if (confirmed !== undefined && confirmed !== account.id) {
			throw new ApiError("conflict", `the username ${login} now belongs to another account than the one you confirmed; look it up again`);
		}
		const config = ctx.github.config;
		if (!config) throw new ApiError("conflict", "sign-in with GitHub is not set up on this relay");
		const member = orgCounts(config.who) && (await ctx.github.orgState(account)) === "member";
		if (!member && !invitesCount(config.who)) throw new ApiError("conflict", `${account.login} is not a member of ${config.organization?.login}, and only members may sign in`);
		ctx.hub.change(now => {
			const target = present(ctx, person);
			// Again: GitHub was asked in between.
			sameVersion(target, version);
			const other = identityByAccount(ctx.db, ctx.github.server, account.id);
			if (other && other.member_id !== person) throw new ApiError("conflict", `${account.login} is linked to ${anyMember(ctx.db, other.member_id)?.name}; unlink it there first`);
			const own = identityOf(ctx.db, person);
			if (own && (own.server !== ctx.github.server || own.subject !== account.id)) throw new ApiError("conflict", `${target.name} is linked to ${own.login}; unlink that first`);
			ctx.github.attach(person, account, member, now);
			record(ctx, `${target.name} → GitHub ${account.login}`, person);
		});
		return personOf(ctx, person);
	},

	"people.unlinkGithub": (ctx, { person, version }) => {
		const keep = ctx.caller.kind === "person" ? ctx.caller.session.hash : "";
		ctx.hub.change(() => {
			const member = found(anyMember(ctx.db, person), "person");
			sameVersion(member, version);
			const identity = identityOf(ctx.db, person);
			if (!identity) throw new ApiError("not_found", `${member.name} has no GitHub account linked`);
			ctx.db.query("DELETE FROM identities WHERE member_id = ?").run(person);
			ctx.db.query("UPDATE members SET lapsed_at = NULL WHERE id = ?").run(person);
			ctx.db.query("DELETE FROM sessions WHERE member_id = ? AND hash <> ?").run(person, keep);
			ctx.hub.forgetIdentity(identity.server, identity.subject, person);
			record(ctx, `${member.name} → GitHub ${identity.login}`, person);
		});
		return personOf(ctx, person);
	},

	"people.setInvitationEnd": (ctx, { person, ends, version }) => {
		const day = endDay(ctx, ends);
		ctx.hub.change(now => {
			const member = present(ctx, person);
			sameVersion(member, version);
			const identity = identityOf(ctx.db, person);
			if (!identity || identity.invited_at === null) throw new ApiError("conflict", `${member.name} was not invited`);
			ctx.db.query("UPDATE identities SET ends_day = ? WHERE member_id = ?").run(day, person);
			if (settle(ctx.db, person, ctx.github.config?.who ?? "both", now, ctx.hub.meter.day()) === "last_owner") {
				throw new ApiError("last_owner", `${member.name} is the only owner; make somebody else an owner first`);
			}
			ctx.hub.markEnds(person, day);
			record(ctx, `${member.name} until ${ends ?? "further notice"}`, person);
		});
		return personOf(ctx, person);
	},

	"invitations.list": ctx => ({ items: openInvitations(ctx.db, ctx.github.server).map(row => view(ctx, row)) }),

	"invitations.lookup": async (ctx, { login }) => {
		const account = await ctx.github.lookup(login);
		const identity = identityByAccount(ctx.db, ctx.github.server, account.id);
		const member = identity && anyMember(ctx.db, identity.member_id);
		return {
			login: account.login,
			account: account.id,
			name: account.name,
			person: member && { id: member.id, name: member.name, role: member.role, state: stateOf(member), github: account.login },
		};
	},

	"invitations.create": async (ctx, input) => {
		const config = ctx.github.config;
		if (!config) throw new ApiError("conflict", "sign-in with GitHub is not set up on this relay");
		if (!invitesCount(config.who)) throw new ApiError("conflict", "only members of the organization may sign in; change who may sign in first");
		const account = await ctx.github.lookup(input.login);
		if (input.account !== undefined && input.account !== account.id) {
			throw new ApiError("conflict", `the username ${input.login} now belongs to another account than the one you confirmed; look it up again`);
		}
		const day = endDay(ctx, input.ends);
		const url = link(ctx);
		const inOrganization = input.person !== undefined && orgCounts(config.who) && (await ctx.github.orgState(account)) === "member";
		const result = ctx.hub.change((now): { member?: string; invitation?: string } => {
			const { projects, teams } = places(ctx, input);
			const server = ctx.github.server;
			const identity = identityByAccount(ctx.db, server, account.id);
			const replaced = repeated(ctx, input.id, { ...input, id: undefined }, invitationById(ctx.db, input.id) !== undefined);
			if (replaced) return identity ? { member: identity.member_id } : { invitation: input.id };
			const actor = actorOf(ctx.caller);
			const inviter = (member: MemberRow) => {
				guardTarget(ctx.caller, member);
				grant(ctx.db, member.id, projects, teams, actor, now);
				ctx.db.query("UPDATE identities SET invited_by = ?, invited_at = ?, ends_day = ? WHERE member_id = ?").run(actor, now, day, member.id);
				if (settle(ctx.db, member.id, config.who, now, ctx.hub.meter.day()) === "last_owner") {
					throw new ApiError("last_owner", `${member.name} is the only owner; an end date would leave none`);
				}
				ctx.hub.markEnds(member.id, day);
				record(ctx, `${member.name} → invited`, member.id);
				return { member: member.id };
			};
			if (identity) {
				const member = present(ctx, identity.member_id);
				if (input.person !== undefined && input.person !== member.id) throw new ApiError("conflict", `${account.login} is linked to ${member.name} already`);
				return inviter(member);
			}
			if (input.person !== undefined) {
				// Saying whose account it is gives whoever holds it that person's place.
				if (ctx.caller.kind !== "cli" && !(ctx.caller.kind === "person" && ctx.caller.member.role === "owner")) {
					throw new ApiError("forbidden", "only an owner may say that an account is somebody's who is here already");
				}
				const member = present(ctx, input.person);
				const own = identityOf(ctx.db, member.id);
				if (own) throw new ApiError("conflict", `${member.name} is linked to ${own.login}; unlink that first`);
				ctx.github.attach(member.id, account, inOrganization, now);
				return inviter(member);
			}
			// Inviting an account again says it anew.
			const open = invitationFor(ctx.db, server, account.id);
			if (open) ctx.db.query("DELETE FROM invitations WHERE id = ?").run(open.id);
			ctx.db.query("INSERT INTO invitations(id, server, subject, login, projects, teams, ends_day, invited_by, invited_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
				input.id,
				server,
				account.id,
				account.login,
				JSON.stringify(projects),
				JSON.stringify(teams),
				day,
				actor,
				now,
			);
			record(ctx, `GitHub ${account.login} → invited`);
			return { invitation: input.id };
		});
		if (result.member !== undefined) return { link: url, person: personOf(ctx, result.member) };
		ctx.hub.log(`invited GitHub account ${account.login}${toName(account.login) ? "" : " (it will get a name made from its number)"}`);
		return { link: url, invitation: view(ctx, found(invitationById(ctx.db, result.invitation ?? ""), "invitation")) };
	},

	"invitations.withdraw": (ctx, { invitation }) => {
		ctx.hub.store.tx(() => {
			const row = found(invitationById(ctx.db, invitation), "invitation");
			ctx.db.query("DELETE FROM invitations WHERE id = ?").run(invitation);
			ctx.hub.forgetInvitation(invitation);
			record(ctx, `GitHub ${row.login} → withdrawn`);
		});
		return {};
	},

	"github.get": ctx => ctx.github.state(),

	"github.setup": (ctx, input) => {
		const { url, cookie } = ctx.github.setup(ctx.origin, input, browser(ctx));
		ctx.flow = cookie;
		return { url };
	},

	"github.configure": async (ctx, input) => {
		await ctx.github.configure(input, { ...by(ctx), action: "github.configure" });
		return ctx.github.state();
	},

	"github.update": async (ctx, input) => {
		await ctx.github.update(input, { ...by(ctx), action: "github.update" });
		return ctx.github.state();
	},

	"github.check": async (ctx, { allow }) => {
		if (!ctx.github.config) throw new ApiError("conflict", "sign-in with GitHub is not set up on this relay");
		ctx.hub.store.tx(() => record(ctx, allow?.map(id => labelOf(ctx.db, id)).join(", ") ?? "github"));
		await ctx.github.check(new Set(allow));
		return ctx.github.state();
	},

	"github.disconnect": ctx => {
		ctx.github.disconnect(by(ctx));
		return ctx.github.state();
	},
};
