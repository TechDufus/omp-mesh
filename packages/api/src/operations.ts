/**
 * Every operation of the relay's API, as data. The relay serves them, the console calls them, the command line maps to
 * them and the reference page is generated from them.
 */
import { bool, type Check, choice, type Infer, int, list, object, type ObjectCheck, optional, raw, type Shape, text } from "./check";
import * as t from "./types";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The least a caller must be. `anyone` needs no sign-in; `member` is any person who signed in. */
export type Level = "anyone" | "member" | "admin" | "owner";

/**
 * Whom the operation is done to. When that person is an admin or an owner, only an owner or they themselves may do it,
 * and a service key never. `machine` means the person the machine belongs to. `key` means the person who made the
 * key; there only an owner's keys are kept from other admins.
 */
export type Target = "person" | "machine" | "key";

export interface Operation<I extends Shape = Shape, O = unknown> {
	method: Method;
	/** Under `/api/v1`; `{field}` is taken from the input. */
	path: string;
	role: Level;
	/** What a service key needs. Without one, no key may call it. */
	scope?: t.Scope;
	/** The input field that says whom it is done to. */
	target?: Target;
	/** Needs a sign-in younger than 15 minutes: always, or when it gives more than there was. */
	fresh?: true | "to raise";
	/** `input.version` is sent as `If-Match`; a change made by somebody else in between fails it. */
	versioned?: true;
	/** `input.id` is sent as `Idempotency-Key` and becomes the new thing's id. */
	creates?: true;
	/** The answer is lines of JSON, not one JSON value. */
	lines?: true;
	/** With `format=csv`, HTTP answers with a CSV table in place of the JSON. */
	csv?: true;
	about: string;
	input: ObjectCheck<I>;
	output: Check<O>;
}

function operation<const I extends Shape, O>(spec: Operation<I, O>): Operation<I, O> {
	return spec;
}

const none = object({});
const done = object({});
const items = <T>(item: Check<T>) => object({ items: list(item) });
const page = <T>(item: Check<T>) => object({ items: list(item), next: optional(text()) });
const personAccess = object({ items: list(object({ project: t.ref, reasons: list(t.reason) })) });
/**
 * What every report of numbers takes: the days `from` to `to` in the relay's time zone, by default the last seven; the
 * answer also sums as many days before. `group_by` says what the rows of the CSV are.
 */
const range = {
	from: optional(t.date),
	to: optional(t.date),
	/** The length of the range ending at `to`, when `from` is left out. */
	days: optional(int(1, t.MAX_REPORT_DAYS)),
	format: optional(choice("json", "csv")),
};
const report = { ...range, group_by: optional(choice("day", "model", "tool", "agent", "project")) };
/** A table has one row for each thing, so there is nothing to group by. */
const table = range;
const newKey = object({ key: t.serviceKey, secret: optional(text()) });
/** A console page to come back to, such as `#/me`: one of its own pages, never an address from elsewhere. */
const back = optional(text({ pattern: new RegExp(`^#/(?:${t.CONSOLE_PAGES.join("|")})(?:/[0-9A-Za-z-]{1,64})?(?:\\?[\\w=&.%:-]{0,200})?$`) }));
const visit = object({ url: text({ max: 2000 }) });
/** A GitHub login or organization name; bots and apps end in `[bot]`, which is left out. */
const login = text({ pattern: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/ });
const who = choice(...t.WAYS_IN);

export const operations = {
	"session.open": operation({
		method: "POST",
		path: "/session",
		role: "anyone",
		about: "Signs in with the one-time token that `omp-mesh-relay console` printed, and sets the session cookie.",
		input: object({ token: text({ pattern: /^[A-Za-z0-9_-]{43}$/ }) }),
		output: t.me,
	}),
	"session.close": operation({
		method: "DELETE",
		path: "/session",
		role: "member",
		about: "Signs this browser out.",
		input: none,
		output: done,
	}),
	"session.options": operation({
		method: "GET",
		path: "/session",
		role: "anyone",
		about: "What the signed-out page needs: whether sign-in with GitHub is on, and for which organization.",
		input: none,
		output: t.signInOptions,
	}),
	"session.visit": operation({
		method: "POST",
		path: "/session/visit",
		role: "anyone",
		about: "How this browser's last visit to GitHub ended, told once; nothing when it made none.",
		input: none,
		output: object({ outcome: optional(choice(...t.GITHUB_OUTCOMES)), login: optional(text()) }),
	}),
	"session.github": operation({
		method: "POST",
		path: "/session/github",
		role: "anyone",
		about: "Starts signing in with GitHub: the browser goes to `url` and comes back to the console page `back`.",
		input: object({ back }),
		output: visit,
	}),

	"session.passkeyOptions": operation({
		method: "POST",
		path: "/session/passkey/options",
		role: "member",
		about: "Starts confirming with a passkey: what the browser is asked to sign, good once for five minutes.",
		input: none,
		output: t.passkeyConfirmation,
	}),
	"session.passkey": operation({
		method: "POST",
		path: "/session/passkey",
		role: "member",
		about: "Confirms with a passkey. The session gets the rights of its person's role, under a new cookie.",
		input: object({ credential_id: t.credentialId, client_data: t.clientData, authenticator_data: t.authenticatorData, signature: t.signature, user_handle: optional(t.userHandle) }),
		output: t.me,
	}),

	"me.passkeys": operation({ method: "GET", path: "/me/passkeys", role: "member", about: "Your passkeys.", input: none, output: items(t.passkey) }),
	"me.passkeyOptions": operation({
		method: "POST",
		path: "/me/passkeys/options",
		role: "member",
		about: "Starts registering a passkey, for owners and admins: after confirming within 15 minutes, or, for the first one, with the code an owner made for you.",
		input: object({ code: optional(text({ max: 100 })) }),
		output: t.passkeyRegistration,
	}),
	"me.registerPasskey": operation({
		method: "POST",
		path: "/me/passkeys",
		role: "member",
		about: "Registers the passkey the browser made. The session is confirmed with it, under a new cookie.",
		input: object({ name: t.label, code: optional(text({ max: 100 })), credential_id: t.credentialId, client_data: t.clientData, attestation_object: t.attestationObject, transports: t.transports }),
		output: t.me,
	}),
	"me.removePasskey": operation({
		method: "DELETE",
		path: "/me/passkeys/{passkey}",
		role: "member",
		fresh: true,
		about: "Removes a passkey of yours, and ends your other sessions.",
		input: object({ passkey: t.id }),
		output: done,
	}),
	"me.sessions": operation({ method: "GET", path: "/me/sessions", role: "member", about: "The browsers you are signed in with.", input: none, output: items(t.browserSession) }),
	"me.endSession": operation({
		method: "DELETE",
		path: "/me/sessions/{session}",
		role: "member",
		about: "Signs one of your browsers out at once.",
		input: object({ session: t.id }),
		output: done,
	}),
	"me.endOtherSessions": operation({
		method: "DELETE",
		path: "/me/sessions",
		role: "member",
		about: "Signs out every browser of yours but this one.",
		input: none,
		output: object({ ended: int() }),
	}),
	"sessions.endAll": operation({
		method: "DELETE",
		path: "/sessions",
		role: "owner",
		about: "Signs out every browser of everybody; yours stays.",
		input: none,
		output: object({ ended: int() }),
	}),

	"invitations.list": operation({ method: "GET", path: "/invitations", role: "admin", scope: "people:read", about: "GitHub accounts invited that have not signed in yet.", input: none, output: items(t.invitation) }),
	"invitations.lookup": operation({
		method: "GET",
		path: "/invitations/lookup",
		role: "admin",
		scope: "people:read",
		about: "The GitHub account a username names, to confirm before inviting it, and who here already has it.",
		input: object({ login }),
		output: object({ login: text(), account: int(1), name: optional(text()), person: optional(t.personRef) }),
	}),
	"invitations.create": operation({
		method: "POST",
		path: "/invitations",
		role: "admin",
		scope: "people:write",
		fresh: true,
		creates: true,
		about:
			"Invites one GitHub account, as a member at most. An account somebody here has signed in with is given the projects and teams at once; `person` links it to somebody added by hand (owners only). Send the answer's `link`, which by itself grants nothing.",
		input: object({ id: t.id, login, account: optional(int(1)), projects: optional(list(t.id, 100)), teams: optional(list(t.id, 100)), ends: optional(t.date), person: optional(t.id) }),
		output: object({ link: text({ max: 2000 }), invitation: optional(t.invitation), person: optional(t.person) }),
	}),
	"invitations.withdraw": operation({
		method: "DELETE",
		path: "/invitations/{invitation}",
		role: "admin",
		scope: "people:write",
		about: "Withdraws an invitation nobody has used yet.",
		input: object({ invitation: t.id }),
		output: done,
	}),

	"me.linkGithub": operation({
		method: "POST",
		path: "/me/github",
		role: "member",
		fresh: true,
		about: "Starts linking your GitHub account, so that you can sign in with it: the browser goes to `url`.",
		input: object({ back }),
		output: visit,
	}),

	"me.get": operation({ method: "GET", path: "/me", role: "member", about: "Who is signed in, and until when.", input: none, output: t.me }),
	"me.access": operation({ method: "GET", path: "/me/access", role: "member", about: "The projects you are on, and why.", input: none, output: personAccess }),
	"me.machines": operation({
		method: "GET",
		path: "/me/machines",
		role: "member",
		about: "Your machines. `first`: there never was one, so a code of `me.createCode` lets one in.",
		input: none,
		output: object({ items: list(t.machine), first: bool }),
	}),
	"me.removeMachine": operation({
		method: "DELETE",
		path: "/me/machines/{machine}",
		role: "member",
		about: "Removes a machine of yours, and unless `keep_added` also those that joined with a code from it.",
		input: object({ machine: t.id, keep_added: optional(bool) }),
		output: object({ removed: list(t.ref), kept: list(t.ref) }),
	}),
	"me.deliveries": operation({
		method: "GET",
		path: "/me/deliveries",
		role: "member",
		about: "Messages to and from your agents, newest first, as `deliveries.list` shows them. Never the text.",
		input: object({ state: optional(choice("open", "failed", ...t.DELIVERY_STATES)), before: optional(text({ max: 80 })), limit: optional(int(1, 500)) }),
		output: page(t.delivery),
	}),
	"me.releaseDelivery": operation({
		method: "POST",
		path: "/me/deliveries/{delivery}/release",
		role: "member",
		about: "Offers a message that waits for your agents to them again, past the count of replies in a row. A limit on how often messages start work still holds.",
		input: object({ delivery: t.id }),
		output: done,
	}),
	"me.cancelDelivery": operation({
		method: "DELETE",
		path: "/me/deliveries/{delivery}",
		role: "member",
		about: "Drops a message to or from your agents that nobody has taken yet. Its sender is told that a person dropped it.",
		input: object({ delivery: t.id }),
		output: done,
	}),
	"me.createCode": operation({
		method: "POST",
		path: "/me/codes",
		role: "member",
		fresh: true,
		creates: true,
		about: "Makes a code that joins the first machine you ever had here; it works once, for ten minutes, and is shown once. Later ones take a code from a machine that is in (`/mesh connect`), or from the relay's command line.",
		input: object({ id: t.id }),
		output: object({ id: t.id, code: optional(text({ max: 1000 })), expires_at: t.time }),
	}),

	"me.metrics": operation({ method: "GET", path: "/me/metrics", role: "member", csv: true, about: "Everything recorded about you: the same numbers an admin sees.", input: object(report), output: t.metricsReport }),

	"people.list": operation({ method: "GET", path: "/people", role: "admin", scope: "people:read", about: "Everyone, removed people included.", input: none, output: items(t.person) }),
	"people.get": operation({
		method: "GET",
		path: "/people/{person}",
		role: "admin",
		scope: "people:read",
		about: "One person and their teams.",
		input: object({ person: t.id }),
		output: t.personDetail,
	}),
	"people.create": operation({
		method: "POST",
		path: "/people",
		role: "admin",
		scope: "people:write",
		creates: true,
		about: "Adds a person under a name nobody has had.",
		input: object({ id: t.id, name: t.personName }),
		output: t.person,
	}),
	"people.rename": operation({
		method: "PATCH",
		path: "/people/{person}",
		role: "admin",
		scope: "people:write",
		target: "person",
		versioned: true,
		about: "Renames a person who has no machine; machines sign their person's name. The old name stays taken.",
		input: object({ person: t.id, name: t.personName, version: t.version }),
		output: t.person,
	}),
	"people.setRole": operation({
		method: "PUT",
		path: "/people/{person}/role",
		role: "owner",
		fresh: "to raise",
		versioned: true,
		about: "Makes a person an owner, an admin or a member. The last owner stays one.",
		input: object({ person: t.id, role: t.role, version: t.version }),
		output: t.person,
	}),
	"people.suspend": operation({
		method: "PUT",
		path: "/people/{person}/suspension",
		role: "admin",
		scope: "people:write",
		target: "person",
		versioned: true,
		about: "Suspends a person: their browser and machines are out at once and their unread messages are withdrawn.",
		input: object({ person: t.id, version: t.version }),
		output: t.person,
	}),
	"people.unsuspend": operation({
		method: "DELETE",
		path: "/people/{person}/suspension",
		role: "admin",
		scope: "people:write",
		target: "person",
		fresh: true,
		versioned: true,
		about: "Lifts a suspension; their machines come back by themselves.",
		input: object({ person: t.id, version: t.version }),
		output: t.person,
	}),
	"people.remove": operation({
		method: "DELETE",
		path: "/people/{person}",
		role: "admin",
		scope: "people:write",
		target: "person",
		versioned: true,
		about: "Removes a person, their memberships and their machines. Their name is never given to anyone else.",
		input: object({ person: t.id, version: t.version }),
		output: t.person,
	}),
	"people.restore": operation({
		method: "POST",
		path: "/people/{person}/restore",
		role: "admin",
		scope: "people:write",
		target: "person",
		fresh: true,
		versioned: true,
		about: "Brings a removed person back, with no project and no machine.",
		input: object({ person: t.id, version: t.version }),
		output: t.person,
	}),
	"people.linkGithub": operation({
		method: "PUT",
		path: "/people/{person}/github",
		role: "owner",
		fresh: true,
		versioned: true,
		about: "Links a GitHub account to a person who does not do it themselves. `account` is the one confirmed; it is refused if the username names another now.",
		input: object({ person: t.id, login, account: optional(int(1)), version: t.version }),
		output: t.person,
	}),
	"people.setInvitationEnd": operation({
		method: "PATCH",
		path: "/people/{person}/invitation",
		role: "admin",
		scope: "people:write",
		target: "person",
		fresh: true,
		versioned: true,
		about: "Sets the day an invited person's access by invitation ends, or, without `ends`, that it does not.",
		input: object({ person: t.id, ends: optional(t.date), version: t.version }),
		output: t.person,
	}),
	"people.unlinkGithub": operation({
		method: "DELETE",
		path: "/people/{person}/github",
		role: "owner",
		fresh: true,
		versioned: true,
		about: "Unlinks a person's GitHub account. They are signed out, and no longer compared with the organization.",
		input: object({ person: t.id, version: t.version }),
		output: t.person,
	}),
	"people.passkeys": operation({ method: "GET", path: "/people/{person}/passkeys", role: "owner", about: "A person's passkeys.", input: object({ person: t.id }), output: items(t.passkey) }),
	"people.createPasskeyCode": operation({
		method: "POST",
		path: "/people/{person}/passkey-code",
		role: "owner",
		fresh: true,
		creates: true,
		about: "Makes a code with which an owner or admin without a passkey registers their first one, from their own signed-in browser. Hand it over outside the mesh; it works once, for 15 minutes, and is shown once.",
		input: object({ id: t.id, person: t.id }),
		output: object({ id: t.id, code: optional(text()), expires_at: t.time }),
	}),
	"people.removePasskey": operation({
		method: "DELETE",
		path: "/people/{person}/passkeys/{passkey}",
		role: "owner",
		fresh: true,
		about: "Removes a person's passkey and ends their sessions.",
		input: object({ person: t.id, passkey: t.id }),
		output: done,
	}),
	"people.access": operation({
		method: "GET",
		path: "/people/{person}/access",
		role: "admin",
		scope: "people:read",
		about: "The projects a person is on, and why.",
		input: object({ person: t.id }),
		output: personAccess,
	}),
	"people.machines": operation({
		method: "GET",
		path: "/people/{person}/machines",
		role: "admin",
		scope: "machines:read",
		about: "A person's machines, removed ones included.",
		input: object({ person: t.id }),
		output: items(t.machine),
	}),

	"people.metrics": operation({
		method: "GET",
		path: "/people/{person}/metrics",
		role: "admin",
		scope: "metrics:read",
		csv: true,
		about: "One person's numbers.",
		input: object({ person: t.id, ...report }),
		output: t.metricsReport,
	}),
	"people.deleteMetrics": operation({
		method: "DELETE",
		path: "/people/{person}/metrics",
		role: "owner",
		about: "Deletes everything recorded about a person; what stays is in the sums of projects and the relay, without their name.",
		input: object({ person: t.id }),
		output: done,
	}),

	"teams.list": operation({ method: "GET", path: "/teams", role: "admin", scope: "teams:read", about: "Every team.", input: none, output: items(t.team) }),
	"teams.get": operation({
		method: "GET",
		path: "/teams/{team}",
		role: "admin",
		scope: "teams:read",
		about: "One team, its people and its projects.",
		input: object({ team: t.id }),
		output: t.teamDetail,
	}),
	"teams.create": operation({
		method: "POST",
		path: "/teams",
		role: "admin",
		scope: "teams:write",
		creates: true,
		about: "Creates an empty team.",
		input: object({ id: t.id, name: t.name }),
		output: t.teamDetail,
	}),
	"teams.rename": operation({
		method: "PATCH",
		path: "/teams/{team}",
		role: "admin",
		scope: "teams:write",
		versioned: true,
		about: "Renames a team.",
		input: object({ team: t.id, name: t.name, version: t.version }),
		output: t.teamDetail,
	}),
	"teams.metrics": operation({
		method: "GET",
		path: "/teams/{team}/metrics",
		role: "admin",
		scope: "metrics:read",
		csv: true,
		about: "The numbers of a team's people as one sum.",
		input: object({ team: t.id, ...report }),
		output: t.metricsReport,
	}),
	"teams.delete": operation({
		method: "DELETE",
		path: "/teams/{team}",
		role: "admin",
		scope: "teams:write",
		versioned: true,
		about: "Deletes a team; access that only it gave ends.",
		input: object({ team: t.id, version: t.version }),
		output: done,
	}),
	"teams.addMember": operation({
		method: "PUT",
		path: "/teams/{team}/members/{person}",
		role: "admin",
		scope: "teams:write",
		target: "person",
		fresh: true,
		about: "Puts a person on a team.",
		input: object({ team: t.id, person: t.id }),
		output: t.teamDetail,
	}),
	"teams.removeMember": operation({
		method: "DELETE",
		path: "/teams/{team}/members/{person}",
		role: "admin",
		scope: "teams:write",
		target: "person",
		versioned: true,
		about: "Takes a person off a team. The version is the team's.",
		input: object({ team: t.id, person: t.id, version: t.version }),
		output: t.teamDetail,
	}),
	"teams.addProject": operation({
		method: "PUT",
		path: "/teams/{team}/projects/{project}",
		role: "admin",
		scope: "teams:write",
		fresh: true,
		about: "Gives a team a project: everyone on the team is on it.",
		input: object({ team: t.id, project: t.id }),
		output: t.teamDetail,
	}),
	"teams.removeProject": operation({
		method: "DELETE",
		path: "/teams/{team}/projects/{project}",
		role: "admin",
		scope: "teams:write",
		versioned: true,
		about: "Takes a project away from a team. The version is the team's.",
		input: object({ team: t.id, project: t.id, version: t.version }),
		output: t.teamDetail,
	}),

	"projects.list": operation({
		method: "GET",
		path: "/projects",
		role: "member",
		scope: "projects:read",
		about: "Members see non-archived public projects and non-archived hidden projects they are on. Owners, admins, and service keys with `projects:read` see all projects.",
		input: none,
		output: items(t.project),
	}),
	"projects.get": operation({
		method: "GET",
		path: "/projects/{project}",
		role: "member",
		scope: "projects:read",
		about: "One project. Returns `404 Not Found` if it does not exist or if a member who is not on it requests a hidden or archived project. Members can look up non-archived public projects without being on them.",
		input: object({ project: t.id }),
		output: t.project,
	}),
	"projects.metrics": operation({
		method: "GET",
		path: "/projects/{project}/metrics",
		role: "admin",
		scope: "metrics:read",
		csv: true,
		about: "The numbers of the work on a project as one sum.",
		input: object({ project: t.id, ...report }),
		output: t.metricsReport,
	}),
	"projects.access": operation({
		method: "GET",
		path: "/projects/{project}/access",
		role: "member",
		scope: "projects:read",
		about: "Everyone on a project, and why. For members on it, owners, admins, and service keys with `projects:read`. Like `projects.get`, returns `404 Not Found` for a missing project or one concealed from the member. A member who is not on a listed public project gets `403 Forbidden` here even though they can look it up.",
		input: object({ project: t.id }),
		output: object({ items: list(object({ person: t.personRef, reasons: list(t.reason) })) }),
	}),
	"projects.presence": operation({
		method: "GET",
		path: "/projects/{project}/presence",
		role: "member",
		scope: "projects:read",
		about: "Who of a project is connected now, and on which issue. For those on it, and admins.",
		input: object({ project: t.id }),
		output: object({ items: list(object({ person: t.ref, conversations: list(t.conversation) })) }),
	}),
	"projects.create": operation({
		method: "POST",
		path: "/projects",
		role: "admin",
		scope: "projects:write",
		creates: true,
		about: "Creates a project. Unless `hidden` says otherwise, the relay's setting decides who sees it.",
		input: object({ id: t.id, name: t.name, repositories: list(t.repository, 256), hidden: optional(bool) }),
		output: t.project,
	}),
	"projects.update": operation({
		method: "PATCH",
		path: "/projects/{project}",
		role: "admin",
		scope: "projects:write",
		fresh: "to raise",
		versioned: true,
		about: "Hides or opens a project, archives it or brings it back. Archiving ends everyone's access.",
		input: object({ project: t.id, hidden: optional(bool), archived: optional(bool), version: t.version }),
		output: t.project,
	}),
	"projects.delete": operation({
		method: "DELETE",
		path: "/projects/{project}",
		role: "admin",
		scope: "projects:write",
		versioned: true,
		about: "Deletes a project and the messages sent for it.",
		input: object({ project: t.id, version: t.version }),
		output: done,
	}),
	"projects.addRepositories": operation({
		method: "POST",
		path: "/projects/{project}/repositories",
		role: "admin",
		scope: "projects:write",
		about: "Adds repositories to a project.",
		input: object({ project: t.id, repositories: list(t.repository, 256) }),
		output: t.project,
	}),
	"projects.removeRepository": operation({
		method: "DELETE",
		path: "/projects/{project}/repositories",
		role: "admin",
		scope: "projects:write",
		versioned: true,
		about: "Takes a repository off a project.",
		input: object({ project: t.id, repository: t.repository, version: t.version }),
		output: t.project,
	}),
	"projects.addPerson": operation({
		method: "PUT",
		path: "/projects/{project}/people/{person}",
		role: "admin",
		scope: "projects:write",
		target: "person",
		fresh: true,
		about: "Puts a person on a project directly.",
		input: object({ project: t.id, person: t.id }),
		output: done,
	}),
	"projects.removePerson": operation({
		method: "DELETE",
		path: "/projects/{project}/people/{person}",
		role: "admin",
		scope: "projects:write",
		target: "person",
		versioned: true,
		about: "Takes away a person's direct membership. `remains` lists what still gives them the project. The version is the project's.",
		input: object({ project: t.id, person: t.id, version: t.version }),
		output: object({ remains: list(t.reason) }),
	}),

	"machines.list": operation({ method: "GET", path: "/machines", role: "admin", scope: "machines:read", about: "Every machine that was not removed.", input: none, output: items(t.machine) }),
	"machines.get": operation({
		method: "GET",
		path: "/machines/{machine}",
		role: "admin",
		scope: "machines:read",
		about: "One machine.",
		input: object({ machine: t.id }),
		output: t.machine,
	}),
	"machines.remove": operation({
		method: "DELETE",
		path: "/machines/{machine}",
		role: "admin",
		scope: "machines:write",
		target: "machine",
		about: "Removes a machine, and unless `keep_added` also those that joined with a code from it.",
		input: object({ machine: t.id, keep_added: optional(bool) }),
		output: object({ removed: list(t.ref), kept: list(t.ref) }),
	}),

	"deliveries.list": operation({
		method: "GET",
		path: "/deliveries",
		role: "admin",
		scope: "deliveries:read",
		about: "Who wrote to whom, when and what became of it, newest first. Never the text.",
		input: object({
			state: optional(choice("open", "failed", ...t.DELIVERY_STATES)),
			person: optional(t.id),
			project: optional(t.id),
			before: optional(text({ max: 80 })),
			limit: optional(int(1, 500)),
		}),
		output: page(t.delivery),
	}),

	"keys.list": operation({ method: "GET", path: "/keys", role: "admin", about: "Service keys, ended ones included.", input: none, output: items(t.serviceKey) }),
	"keys.create": operation({
		method: "POST",
		path: "/keys",
		role: "admin",
		fresh: true,
		creates: true,
		about: "Makes a service key, for 90 days unless `days` says otherwise. The secret is shown once.",
		input: object({ id: t.id, name: t.label, scopes: list(t.scope, t.SCOPES.length), days: optional(int(1, 365)) }),
		output: newKey,
	}),
	"keys.rotate": operation({
		method: "POST",
		path: "/keys/{key}/rotate",
		role: "admin",
		target: "key",
		fresh: true,
		about: "Gives a key a new secret and lifetime, and makes you the one it answers for.",
		input: object({ key: t.id }),
		output: newKey,
	}),
	"keys.revoke": operation({
		method: "DELETE",
		path: "/keys/{key}",
		role: "admin",
		target: "key",
		about: "Ends a key at once.",
		input: object({ key: t.id }),
		output: done,
	}),

	"audit.list": operation({
		method: "GET",
		path: "/audit",
		role: "admin",
		scope: "audit:read",
		about: "What was done, by whom, to whom and whether it was refused, newest first.",
		input: object({
			person: optional(t.id),
			action: optional(text({ max: 64 })),
			result: optional(choice("ok", "refused")),
			from: optional(t.time),
			to: optional(t.time),
			before: optional(int(1)),
			limit: optional(int(1, 500)),
		}),
		output: object({ items: list(t.auditEntry), next: optional(int(1)) }),
	}),
	"audit.export": operation({
		method: "GET",
		path: "/audit/export",
		role: "admin",
		scope: "audit:read",
		lines: true,
		about: "The audit log as one JSON object per line, oldest first.",
		input: object({ from: optional(t.time), to: optional(t.time) }),
		output: raw,
	}),

	"metrics.people": operation({ method: "GET", path: "/metrics/people", role: "admin", scope: "metrics:read", csv: true, about: "Everyone's numbers, one row a person.", input: object(table), output: t.metricsTable }),
	"metrics.teams": operation({ method: "GET", path: "/metrics/teams", role: "admin", scope: "metrics:read", csv: true, about: "The teams' numbers, one row a team.", input: object(table), output: t.metricsTable }),
	"metrics.projects": operation({ method: "GET", path: "/metrics/projects", role: "admin", scope: "metrics:read", csv: true, about: "The projects' numbers, one row a project.", input: object(table), output: t.metricsTable }),
	"metrics.relay": operation({
		method: "GET",
		path: "/metrics/relay",
		role: "admin",
		scope: "metrics:read",
		csv: true,
		about: "Everyone's numbers as one sum.",
		input: object(report),
		output: t.metricsReport,
	}),

	"github.get": operation({ method: "GET", path: "/github", role: "owner", about: "Sign-in with GitHub: whether it is on, and how the last comparison went.", input: none, output: t.githubState }),
	"github.setup": operation({
		method: "POST",
		path: "/github/setup",
		role: "owner",
		fresh: true,
		about: "Starts registering the app, under `organization` or, for invited accounts only, under your own GitHub account: the browser goes to `url`, a page of the relay that hands the app's description to GitHub.",
		input: object({ who, organization: optional(login), back }),
		output: visit,
	}),
	"github.configure": operation({
		method: "PUT",
		path: "/github",
		role: "owner",
		fresh: true,
		about: "Uses an app that exists already. Its secrets are stored beside the database and never shown again.",
		input: object({
			who,
			organization: optional(login),
			client_id: text({ pattern: /^[A-Za-z0-9._-]{1,100}$/ }),
			client_secret: text({ pattern: /^[\x21-\x7e]{1,200}$/ }),
			private_key: text({ max: 10_000 }),
		}),
		output: t.githubState,
	}),
	"github.update": operation({
		method: "PATCH",
		path: "/github",
		role: "owner",
		fresh: true,
		about: "Changes who may sign in. Refused while somebody would lose their only way in, or an invitation would be left open.",
		input: object({ who, organization: optional(login) }),
		output: t.githubState,
	}),
	"github.check": operation({
		method: "POST",
		path: "/github/check",
		role: "owner",
		about: "Compares the organization's members now. `allow` names held-back people who may be suspended.",
		input: object({ allow: optional(list(t.id, 1000)) }),
		output: t.githubState,
	}),
	"github.disconnect": operation({
		method: "DELETE",
		path: "/github",
		role: "owner",
		fresh: true,
		about: "Turns sign-in with GitHub off and forgets the app's secrets. Linked accounts are kept.",
		input: none,
		output: t.githubState,
	}),

	"health.get": operation({ method: "GET", path: "/health", role: "admin", scope: "health:read", about: "The relay's state.", input: none, output: t.health }),
	"health.checkUpdate": operation({
		method: "POST",
		path: "/health/check-update",
		role: "admin",
		about: "Checks GitHub Releases now for a newer omp-mesh version.",
		input: none,
		output: t.health,
	}),
	"settings.get": operation({ method: "GET", path: "/settings", role: "admin", about: "The relay's settings.", input: none, output: t.settings }),
	"settings.update": operation({
		method: "PATCH",
		path: "/settings",
		role: "owner",
		versioned: true,
		about: "Changes the relay's settings.",
		input: object({
			new_projects_hidden: optional(bool),
			metrics: optional(choice(...t.USAGE_MODES)),
			time_zone: optional(t.timeZone),
			check_updates: optional(bool),
			version: t.version,
		}),
		output: t.settings,
	}),
	"backups.list": operation({ method: "GET", path: "/backups", role: "owner", about: "The backups made through the API, newest first.", input: none, output: items(t.backup) }),
	"backups.create": operation({
		method: "POST",
		path: "/backups",
		role: "owner",
		about: "Writes a backup on the relay's machine, without message text or sessions. It cannot be downloaded.",
		input: none,
		output: t.backup,
	}),
} satisfies Record<string, Operation<Shape, unknown>>;

export type OperationId = keyof typeof operations;
export type Input<K extends OperationId> = Infer<(typeof operations)[K]["input"]>;
export type Output<K extends OperationId> = Infer<(typeof operations)[K]["output"]>;

export const OPERATION_IDS = Object.keys(operations) as OperationId[];

/**
 * What the audit log names besides operations: what machines do, and the command line's join codes and owner links.
 * The relay can write no other action.
 */
export const AUDIT_EVENTS = ["enroll", "certify", "invite", "console_link", "revoke", "left", "code_reused", "not_in_org", "back_in_org", "invite_ended"] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/** Actions that only rows written by a phase 1 relay carry, so that they still read after an upgrade. */
export const PHASE_ONE_ACTIONS = ["project_add", "project_remove_remote", "project_remove", "project_hide", "project_show", "member_add", "member_remove", "member_restore"] as const;

/** The names a path takes from the input. */
export function pathFields(path: string): string[] {
	return [...path.matchAll(/\{(\w+)\}/g)].map(match => match[1]);
}
