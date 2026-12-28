/**
 * Sign-in with GitHub: registering the app, the visits of browsers to GitHub and back, who is let in, and the hourly
 * comparison with the organization's members.
 *
 * A person is found by the GitHub account's numeric id and by nothing else. Why they may sign in is recorded with the
 * account: the organization, an invitation, or both.
 */
import { createPrivateKey } from "node:crypto";
import { ApiError, type GithubOutcome, type GithubState, type SignInOptions, type WayIn } from "@omp-mesh/api";
import { HOUR, isMisleadingName, isProfileName, MINUTE, newSecret, sameText, sha256, toName } from "@omp-mesh/protocol";
import type { Hub } from "../hub";
import type { Passkeys } from "../passkey/policy";
import { openSession, type SessionRow } from "../api/session";
import { anyMember, audit, createMember, everNamed, freeName, memberById, memberName } from "../store/directory";
import {
	addIdentity,
	GITHUB_GRACE_MS,
	grant,
	holds,
	type Identity,
	identities,
	identityByAccount,
	identityOf,
	invitationFor,
	invitationHolds,
	invitesCount,
	lapses,
	openInvitations,
	orgCounts,
	settle,
} from "../store/identities";
import { GithubApi, GithubError } from "./client";
import { type GithubConfig, readConfig, removeConfig, writeConfig } from "./config";

/** How long a browser may take to GitHub and back; registering an app has a form to fill in. */
const FLOW_MS = 10 * MINUTE;
const SETUP_FLOW_MS = 60 * MINUTE;
/** How long what happened waits for the page to ask. */
const UNTOLD_MS = 5 * MINUTE;
const MAX_FLOWS = 4096;
/** More people than this leaving the organization at once are not suspended without a word. */
const MAX_AT_ONCE = 3;
const DEFAULT_BACK = "#/overview";

export const FLOW_COOKIE = "mesh_github";
export const FLOW_COOKIE_SECONDS = SETUP_FLOW_MS / 1000;

interface Flow {
	kind: "sign_in" | "link" | "setup";
	/** Hash of the cookie that ties this to one browser. */
	browser: string;
	verifier: string;
	/** The `redirect_uri` GitHub was given, which the exchange must repeat. */
	redirect: string;
	back: string;
	expires: number;
	/** Who is linking or setting up, and the session they began in. */
	member?: string;
	session?: string;
	who?: WayIn;
	organization?: string;
	/** What the relay's own page hands to GitHub. */
	registration?: Registration;
}

/** What the relay's own page posts to GitHub, and what it says about it first. */
export interface Registration {
	action: string;
	manifest: string;
	name: string;
	who: WayIn;
	organization?: string;
}

/** Where to send the browser, and what its page is to be told. */
export interface Finished {
	location: string;
	/** A new session. */
	session?: string;
	/** Told once, to this browser only, through `session.visit`; `login` is the account it is about. */
	outcome?: GithubOutcome;
	login?: string;
}

/** Where a person stands with the organization. */
type OrgState = "member" | "pending" | "not";

interface Viewer {
	id: number;
	login: string;
	name?: string;
}

function displayName({ name }: Viewer): string | null {
	const label = name?.normalize().replace(/ +/g, " ").replace(/^ | $/g, "");
	return label && isProfileName(label) ? label : null;
}

interface CheckRow {
	checked_at: number | null;
	ok_at: number | null;
	problem: string | null;
	held_back: string;
	installed: number;
	restored: number;
}

export interface SignInEnv {
	hub: Hub;
	dir: string;
	/** The addresses a browser may use to reach this relay: the public one and this machine's own. */
	origins: readonly string[];
	/** What a session may do without a passkey, for the visits that change sign-in. */
	passkeys: Passkeys;
	log: (line: string) => void;
}

/** A page of this relay, never anywhere else. Nothing about the visit goes into the address. */
function location(back: string | undefined, outcome?: GithubOutcome, login?: string): Finished {
	return { location: `/${back ?? DEFAULT_BACK}`, outcome, login };
}

export class GithubSignIn {
	readonly api: GithubApi;
	readonly server: string;
	readonly #env: SignInEnv;
	#config: GithubConfig | undefined;
	#flows = new Map<string, Flow>();
	/** By the hash of a browser's cookie: what it has not been told yet. */
	#untold = new Map<string, { outcome: GithubOutcome; login?: string; expires: number }>();
	/** The browser that registered the app, which GitHub sends back once more when it has installed it. */
	#registrar: { browser: string; expires: number } | undefined;
	#token: { value: string; expires_at: number } | undefined;
	#checking: Promise<void> | undefined;
	#attempted = Number.NEGATIVE_INFINITY;
	#failed = false;
	#expired = Number.NEGATIVE_INFINITY;
	#closed = new AbortController();

	constructor(env: SignInEnv) {
		this.#env = env;
		this.server = env.hub.githubUrl;
		this.api = new GithubApi(this.server, () => env.hub.store.now(), this.#closed.signal);
		const config = readConfig(env.dir);
		if (config && config.server !== this.server) env.log(`sign-in with GitHub was set up for ${config.server}, not ${this.server}; it stays off until --github-url names that server`);
		else this.#config = config;
		const db = env.hub.store.db;
		if (!this.#config || !orgCounts(this.#config.who)) db.run("DELETE FROM github_check");
	}

	get config(): GithubConfig | undefined {
		return this.#config;
	}

	get callbacks(): string[] {
		return this.#env.origins.map(origin => `${origin}/github/callback`);
	}

	close(): void {
		this.#closed.abort();
	}

	#today(): number {
		return this.#env.hub.meter.day();
	}

	#configured(): GithubConfig {
		if (!this.#config) throw new ApiError("conflict", "sign-in with GitHub is not set up on this relay");
		return this.#config;
	}

	#checkRow(): CheckRow | undefined {
		return this.#env.hub.store.db.query<CheckRow, []>("SELECT checked_at, ok_at, problem, held_back, installed, restored FROM github_check").get() ?? undefined;
	}

	options(): SignInOptions {
		const config = this.#config;
		return { github: config && { who: config.who, organization: orgCounts(config.who) ? config.organization?.login : undefined } };
	}

	state(): GithubState {
		const { hub } = this.#env;
		const db = hub.store.db;
		const config = this.#config;
		const check = this.#checkRow();
		const org = config && orgCounts(config.who) ? config.organization : undefined;
		const owner = config?.app.owner;
		const held: string[] = check ? JSON.parse(check.held_back) : [];
		return {
			server: this.server,
			callbacks: this.callbacks,
			app: config && {
				who: config.who,
				organization: org?.login,
				slug: config.app.slug,
				url: config.app.url,
				settings_url: owner?.organization ? `${this.server}/organizations/${owner.login}/settings/apps/${config.app.slug}` : `${this.server}/settings/apps/${config.app.slug}`,
				install_url: org && `${config.app.url}/installations/new`,
				installed: org && check?.installed === 1,
				public: config.app.public,
			},
			checked_at: check?.checked_at ?? undefined,
			ok_at: check?.ok_at ?? undefined,
			problem: check?.problem ?? undefined,
			waiting: this.#waiting(check),
			held_back: held.flatMap(id => {
				const member = memberById(db, id);
				return member ? [{ person: { id, name: member.name }, role: member.role, github: identityOf(db, id)?.login }] : [];
			}),
			linked: db.query<{ n: number }, []>("SELECT count(*) AS n FROM identities i JOIN members m ON m.id = i.member_id WHERE m.removed_at IS NULL").get()?.n ?? 0,
		};
	}

	#waiting(check: CheckRow | undefined): boolean {
		if (!check) return false;
		return check.restored === 1 || (check.ok_at !== null && this.#env.hub.store.now() - check.ok_at >= GITHUB_GRACE_MS);
	}

	// Beginning a visit to GitHub.

	#flow(flow: Omit<Flow, "browser" | "verifier" | "redirect" | "expires">, origin: string | undefined, path: string): { state: string; cookie: string; flow: Flow } {
		const now = this.#env.hub.store.now();
		if (origin === undefined || !this.#env.origins.includes(origin)) {
			const { origins } = this.#env;
			throw new ApiError("conflict", origins.length > 0 ? `GitHub can send you back to ${origins.join(" or ")} only; open the console there` : "signing in with GitHub needs a public address here; start the relay with `--public-url https://…`");
		}
		// Kept a while past their time, so that whoever comes back late is told why.
		for (const [state, each] of this.#flows) if (each.expires + SETUP_FLOW_MS <= now) this.#flows.delete(state);
		if (this.#flows.size >= MAX_FLOWS) this.#flows.delete(this.#flows.keys().next().value ?? "");
		const state = newSecret();
		const cookie = newSecret();
		const made: Flow = { ...flow, browser: sha256(cookie), verifier: newSecret(), redirect: `${origin}${path}`, expires: now + (flow.kind === "setup" ? SETUP_FLOW_MS : FLOW_MS) };
		this.#flows.set(sha256(state), made);
		return { state, cookie, flow: made };
	}

	/** Signs in, or links the account of the person given. */
	authorize(origin: string | undefined, back: string | undefined, link?: { member: string; session: string }): { url: string; cookie: string } {
		const config = this.#configured();
		const { state, cookie, flow } = this.#flow({ kind: link ? "link" : "sign_in", back: back ?? DEFAULT_BACK, ...link }, origin, "/github/callback");
		const query = new URLSearchParams({
			client_id: config.app.client_id,
			redirect_uri: flow.redirect,
			state,
			// S256 of the verifier, which never leaves the relay.
			code_challenge: sha256(flow.verifier),
			code_challenge_method: "S256",
			allow_signup: "false",
		});
		return { url: `${this.server}/login/oauth/authorize?${query}`, cookie };
	}

	/**
	 * Prepares the manifest GitHub registers the app from
	 * (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). `url` is a page of
	 * the relay that posts it, so that only that page may send a form anywhere else.
	 */
	setup(origin: string | undefined, input: { who: WayIn; organization?: string; back?: string }, owner: { member: string; session: string; name: string }): { url: string; cookie: string } {
		const { who, back } = input;
		const organization = orgCounts(who) ? input.organization : undefined;
		if (orgCounts(who) && !organization) throw new ApiError("bad_request", "name the organization");
		const { state, cookie, flow } = this.#flow({ kind: "setup", back: back ?? "#/settings", who, organization, member: owner.member, session: owner.session }, origin, "/github/setup");
		const base = new URL(flow.redirect).origin;
		const manifest = {
			// GitHub's app names are unique across all of GitHub and at most 34 long; the form lets one change it.
			name: (organization ? `omp-mesh ${organization}` : `omp-mesh ${owner.name} ${newSecret().slice(0, 4)}`).slice(0, 34),
			url: base,
			description: "Sign-in for an omp-mesh relay. It reads who is a member; it has no access to code.",
			redirect_url: flow.redirect,
			callback_urls: this.callbacks,
			// Invited accounts are not the owner's own people, and only a public app lets them authorize it.
			public: invitesCount(who),
			default_events: [],
			...(organization !== undefined && { default_permissions: { members: "read" }, setup_url: `${base}/github/installed` }),
		};
		const where = organization === undefined ? "/settings/apps/new" : `/organizations/${organization}/settings/apps/new`;
		flow.registration = { action: `${this.server}${where}?${new URLSearchParams({ state })}`, manifest: JSON.stringify(manifest), name: manifest.name, who, organization };
		return { url: `${base}/github/register?${new URLSearchParams({ state })}`, cookie };
	}

	/** What the registering page shows, to the browser that asked for it; else where to send whoever asks. */
	registration(state: string | null, cookie: string | undefined): Registration | Finished {
		const flow = this.#begun(state, cookie, ["setup"]);
		if (!flow?.registration) return location("#/settings");
		return flow.expires > this.#env.hub.store.now() ? flow.registration : location("#/settings", "expired");
	}

	/** Whether this browser is on its way back from GitHub: such a visit is not turned away for what others do. */
	expects(state: string | null, cookie: string | undefined): boolean {
		const flow = this.#begun(state, cookie, ["sign_in", "link", "setup"]);
		return flow !== undefined && flow.expires > this.#env.hub.store.now();
	}

	/**
	 * After the app was installed: the address GitHub came with is not believed, only asked about. Only the browser that
	 * registered the app is told the answer.
	 */
	async installed(cookie: string | undefined): Promise<Finished> {
		// However short ago the last comparison was: it may have run between registering the app and installing it.
		if (this.#checkRow()?.installed !== 1) await this.check();
		const own = cookie !== undefined && this.#registrar?.browser === sha256(cookie) && this.#registrar.expires > this.#env.hub.store.now();
		const outcome = this.#checkRow()?.installed === 1 ? "installed" : "not_installed";
		return location("#/settings", own ? outcome : undefined);
	}

	/** Keeps what happened for this browser until its page asks. */
	keep(cookie: string, outcome: GithubOutcome, login?: string): void {
		if (this.#untold.size >= MAX_FLOWS) this.#untold.delete(this.#untold.keys().next().value ?? "");
		this.#untold.set(sha256(cookie), { outcome, login, expires: this.#env.hub.store.now() + UNTOLD_MS });
	}

	/** What this browser has not been told, once. */
	tell(cookie: string | undefined): { outcome?: GithubOutcome; login?: string } {
		if (cookie === undefined) return {};
		const key = sha256(cookie);
		const kept = this.#untold.get(key);
		this.#untold.delete(key);
		return kept && kept.expires > this.#env.hub.store.now() ? { outcome: kept.outcome, login: kept.login } : {};
	}

	// Coming back.

	/**
	 * The flow a browser began, its time over or not: its `state` and its cookie must both be the ones it left with, so
	 * that no address by itself says anything.
	 */
	#begun(state: string | null, cookie: string | undefined, kinds: readonly Flow["kind"][]): Flow | undefined {
		if (state === null || cookie === undefined) return undefined;
		const flow = this.#flows.get(sha256(state));
		return flow && kinds.includes(flow.kind) && sameText(flow.browser, sha256(cookie)) ? flow : undefined;
	}

	/** The same, and it works once. */
	#take(state: string | null, cookie: string | undefined, kinds: readonly Flow["kind"][]): Flow | undefined {
		const flow = this.#begun(state, cookie, kinds);
		if (flow && state !== null) this.#flows.delete(sha256(state));
		return flow;
	}

	/** A sign-in or a link coming back. */
	async callback(query: URLSearchParams, cookie: string | undefined, session: SessionRow | undefined, browser: { address: string; userAgent?: string }): Promise<Finished> {
		const { address } = browser;
		const flow = this.#take(query.get("state"), cookie, ["sign_in", "link"]);
		if (!flow) return location(undefined);
		if (flow.expires <= this.#env.hub.store.now()) return location(flow.back, "expired");
		const error = query.get("error");
		if (error !== null) return location(flow.back, error === "access_denied" ? "cancelled" : "app_refused");
		const code = query.get("code");
		const config = this.#config;
		if (code === null) return location(flow.back, "expired");
		if (!config) return location(flow.back, "not_set_up");
		if (flow.kind === "link" && (session === undefined || session.hash !== flow.session || session.member_id !== flow.member)) return location(flow.back, "session_ended");
		if (flow.kind === "sign_in" && this.#checkRow()?.restored === 1) return location(flow.back, "waiting");
		try {
			const exchanged = await this.api.exchange(config, code, flow.redirect, flow.verifier);
			if ("error" in exchanged) return location(flow.back, exchanged.error === "bad_verification_code" ? "expired" : "app_refused");
			// The token is used for this one question and then forgotten.
			const viewer = await this.api.viewer(exchanged.token);
			const org = orgCounts(config.who) ? await this.orgState(viewer) : undefined;
			if (this.#closed.signal.aborted) return location(flow.back, "unreachable");
			return flow.kind === "link" ? this.#link(flow, config, viewer, org, address) : this.#signIn(flow, config, viewer, org, session, browser);
		} catch (error) {
			return location(flow.back, this.#outcomeOf(error));
		}
	}

	#outcomeOf(error: unknown): GithubOutcome {
		if (!(error instanceof GithubError)) throw error;
		this.#env.log(`GitHub: ${error.message}`);
		if (error.kind === "unreachable") return "unreachable";
		return error.status === 404 ? "not_installed" : "app_refused";
	}

	/** A token of the installation on the organization recorded, and on no other. */
	async #installationToken(): Promise<string> {
		const config = this.#configured();
		if (this.#token && this.#token.expires_at - this.#env.hub.store.now() > MINUTE) return this.#token.value;
		const installation = await this.#installation(config);
		const made = await this.api.installationToken(config, installation);
		this.#token = { value: made.token, expires_at: made.expires_at };
		return made.token;
	}

	async #installation(config: GithubConfig): Promise<number> {
		const organization = config.organization;
		if (!organization) throw new GithubError("refused", "no organization is set");
		const found = await this.api.installation(config, organization.login);
		if (!found) {
			throw new GithubError("refused", `the app is not installed on ${organization.login}: install it at ${config.app.url}/installations/new. If the organization was renamed, give its new name`, 404);
		}
		if (found.account.id !== organization.id) throw new GithubError("refused", `${organization.login} is now another organization than the one this relay was set up with`);
		if (!found.permissions.members) throw new GithubError("refused", "the app may not read members: give it the organization permission Members: read, and accept it on the installation");
		if (found.suspended_at) throw new GithubError("refused", `the app's installation on ${organization.login} is suspended`);
		return found.id;
	}

	/** By the relay's own token, never the person's: "not a member" and "the app may not ask" must not look alike. */
	async orgState(account: Viewer): Promise<OrgState> {
		const organization = this.#configured().organization;
		if (!organization) return "not";
		const found = await this.api.membership(await this.#installationToken(), organization.login, account.login);
		if (!found) return "not";
		if (found.organization !== organization.id) throw new GithubError("refused", `${organization.login} is now another organization than the one this relay was set up with`);
		if (found.user !== account.id) return "not";
		return found.state === "active" ? "member" : "pending";
	}

	#refused(flow: Flow, outcome: GithubOutcome, viewer: Viewer, address: string, member?: string): Finished {
		this.#env.hub.refusedSignIn(member ?? "stranger", "session.github", `GitHub account ${viewer.login}: ${outcome}`, { person: member, address });
		return location(flow.back, outcome, viewer.login);
	}

	#signIn(flow: Flow, config: GithubConfig, viewer: Viewer, org: OrgState | undefined, previous: SessionRow | undefined, browser: { address: string; userAgent?: string }): Finished {
		const { hub } = this.#env;
		const db = hub.store.db;
		const { address } = browser;
		const result = hub.change(now => this.#admit(config, viewer, org, now));
		if (result.refused !== undefined) return this.#refused(flow, result.refused, viewer, address, result.member);
		const session = hub.store.tx(now => {
			// A new session each time; the one this browser had is over.
			if (previous) db.query("DELETE FROM sessions WHERE hash = ?").run(previous.hash);
			audit(db, now, result.member, "session.github", memberName(db, result.member), { person: result.member, address });
			return openSession(db, result.member, now, "github", browser.userAgent);
		});
		return { ...location(flow.back), session };
	}

	/** Who this account is here, adding a person it lets in for the first time. */
	#admit(config: GithubConfig, viewer: Viewer, org: OrgState | undefined, now: number): { member: string; refused?: undefined } | { member?: string; refused: GithubOutcome } {
		const { hub } = this.#env;
		const db = hub.store.db;
		const today = this.#today();
		const { who } = config;
		const stranger: GithubOutcome = org === "pending" ? "pending" : who === "organization" ? "not_member" : "not_invited";
		const known = identityByAccount(db, this.server, viewer.id);
		if (known) {
			const member = anyMember(db, known.member_id);
			if (!member || member.removed_at !== null) return { member: known.member_id, refused: "removed" };
			const orgMember = org === undefined ? known.org_member : org === "member" ? 1 : known.org_member === null ? null : 0;
			db.query("UPDATE identities SET login = ?, display_name = ?, verified_at = ?, org_member = ? WHERE member_id = ?").run(viewer.login, displayName(viewer), now, orgMember, member.id);
			settle(db, member.id, who, now, today);
			if (member.suspended_at !== null) return { member: member.id, refused: "suspended" };
			const identity = identityOf(db, member.id) ?? known;
			// Somebody added by hand who linked their own account has no condition, but must be a member where only members come in.
			const unconditional = identity.org_member === null && identity.invited_at === null && who !== "organization";
			if (!unconditional && !holds(identity, who, today)) {
				const ended = identity.invited_at !== null && invitesCount(who) && !invitationHolds(identity, today);
				// Somebody who was in through the organization is told that, not that nobody invited them.
				const left = identity.org_member !== null && org === "not";
				return { member: member.id, refused: ended ? "invite_ended" : left ? "not_member" : stranger };
			}
			return { member: member.id };
		}

		const open = invitationFor(db, this.server, viewer.id);
		const invitation = open && invitesCount(who) ? open : undefined;
		const ended = invitation !== undefined && invitation.ends_day !== null && today >= invitation.ends_day;
		const invited = invitation !== undefined && !ended ? invitation : undefined;
		if (!invited && org !== "member") return { refused: ended ? "invite_ended" : stranger };

		const id = crypto.randomUUID();
		const name = freeName(toName(viewer.login) ?? `gh-${viewer.id}`.slice(0, 24), each => isMisleadingName(each) || everNamed(db, each) !== undefined);
		createMember(db, id, name, now);
		addIdentity(db, {
			server: this.server,
			subject: viewer.id,
			member_id: id,
			login: viewer.login,
			display_name: displayName(viewer),
			linked_at: now,
			verified_at: now,
			org_member: org === "member" ? 1 : null,
			invited_by: invited?.invited_by ?? null,
			invited_at: invited?.invited_at ?? null,
			ends_day: invited?.ends_day ?? null,
		});
		this.redeem(id, viewer.id, now);
		audit(db, now, id, "people.create", name, { person: id });
		return { member: id };
	}

	/**
	 * Gives a person what an open invitation of their account promised, and ends the invitation, in the relay's record
	 * of what was taken too, so that an older backup does not bring it back.
	 */
	redeem(memberId: string, subject: number, now: number): void {
		const { hub } = this.#env;
		const db = hub.store.db;
		const invitation = invitationFor(db, this.server, subject);
		if (!invitation) return;
		const config = this.#config;
		if (config && invitesCount(config.who) && (invitation.ends_day === null || this.#today() < invitation.ends_day)) {
			grant(db, memberId, JSON.parse(invitation.projects), JSON.parse(invitation.teams), invitation.invited_by, now);
			db.query("UPDATE identities SET invited_by = ?, invited_at = ?, ends_day = ? WHERE member_id = ?").run(invitation.invited_by, invitation.invited_at, invitation.ends_day, memberId);
		}
		db.query("DELETE FROM invitations WHERE id = ?").run(invitation.id);
		hub.forgetInvitation(invitation.id);
	}

	#link(flow: Flow, config: GithubConfig, viewer: Viewer, org: OrgState | undefined, address: string): Finished {
		const { hub } = this.#env;
		const db = hub.store.db;
		const member = flow.member ?? "";
		// Where only members come in, an account of anybody else would be useless to link.
		if (!invitesCount(config.who) && org !== "member") return this.#refused(flow, org === "pending" ? "pending" : "not_member", viewer, address, member);
		const outcome = hub.change((now): GithubOutcome => {
			const other = identityByAccount(db, this.server, viewer.id);
			if (other && other.member_id !== member) return "taken";
			const own = identityOf(db, member);
			if (own && (own.server !== this.server || own.subject !== viewer.id)) return "already_linked";
			this.attach(member, viewer, org === "member", now);
			audit(db, now, member, "me.linkGithub", `${memberName(db, member)} → GitHub ${viewer.login}`, { person: member, address });
			return "linked";
		});
		return location(flow.back, outcome);
	}

	/** Records that this account is this person's. Call inside a change, with neither of them linked elsewhere. */
	attach(memberId: string, account: Viewer, orgMember: boolean, now: number): void {
		const { hub } = this.#env;
		const db = hub.store.db;
		if (identityOf(db, memberId)) db.query("UPDATE identities SET login = ?, display_name = ?, verified_at = ?, org_member = coalesce(?, org_member) WHERE member_id = ?").run(account.login, displayName(account), now, orgMember ? 1 : null, memberId);
		else {
			addIdentity(db, {
				server: this.server,
				subject: account.id,
				member_id: memberId,
				login: account.login,
				display_name: displayName(account),
				linked_at: now,
				verified_at: now,
				org_member: orgMember ? 1 : null,
				invited_by: null,
				invited_at: null,
				ends_day: null,
			});
		}
		hub.linked(this.server, account.id, memberId);
		this.redeem(memberId, account.id, now);
		settle(db, memberId, this.#config?.who ?? "both", now, this.#today());
	}

	/** The new app coming back from GitHub with a one-time code. */
	async registered(query: URLSearchParams, cookie: string | undefined, session: SessionRow | undefined, { address }: { address: string }): Promise<Finished> {
		const flow = this.#take(query.get("state"), cookie, ["setup"]);
		const code = query.get("code");
		if (!flow) return location("#/settings");
		if (code === null || flow.who === undefined || flow.expires <= this.#env.hub.store.now()) return location("#/settings", "expired");
		const owner = session && memberById(this.#env.hub.store.db, session.member_id);
		if (!session || session.hash !== flow.session || !owner || this.#env.passkeys.rights(session, owner.role) !== "owner") return location(flow.back, "session_ended");
		try {
			const app = await this.api.convert(code);
			const organization = flow.organization;
			const ownedByOrganization = app.owner.type === "Organization";
			if (organization === undefined ? ownedByOrganization : !ownedByOrganization || app.owner.login.toLowerCase() !== organization.toLowerCase()) {
				return location(flow.back, "wrong_organization");
			}
			await this.use(
				{
					server: this.server,
					who: flow.who,
					organization: organization === undefined ? undefined : { id: app.owner.id, login: app.owner.login },
					app: { slug: app.slug, client_id: app.client_id, url: app.html_url, owner: { login: app.owner.login, organization: ownedByOrganization }, public: invitesCount(flow.who) },
					client_secret: app.client_secret,
					private_key: app.pem,
				},
				{ actor: owner.id, action: "github.setup", address },
			);
			this.#registrar = { browser: flow.browser, expires: this.#env.hub.store.now() + SETUP_FLOW_MS };
			return location(flow.back, "created");
		} catch (error) {
			if (error instanceof ApiError) return location(flow.back, "taken");
			return location(flow.back, this.#outcomeOf(error));
		}
	}

	/** An app entered by hand, checked against GitHub before anything is kept. */
	async configure(
		input: { who: WayIn; organization?: string; client_id: string; client_secret: string; private_key: string },
		by: { actor: string; action: "github.configure"; address?: string },
	): Promise<void> {
		try {
			createPrivateKey(input.private_key);
		} catch {
			throw new ApiError("bad_request", "the private key is not a PEM key; paste the whole file GitHub gave you");
		}
		const key = { private_key: input.private_key, app: { client_id: input.client_id } };
		const app = await this.#asked(() => this.api.app(key), "GitHub refuses that client id with that private key");
		if (app.client_id !== input.client_id) throw new ApiError("bad_request", "that private key belongs to another app than the client id");
		const organization = orgCounts(input.who) ? await this.#organization(key, app.html_url, input.organization) : undefined;
		await this.use(
			{
				server: this.server,
				who: input.who,
				organization,
				app: { slug: app.slug, client_id: app.client_id, url: app.html_url, owner: { login: app.owner.login, organization: app.owner.type === "Organization" } },
				client_secret: input.client_secret,
				private_key: input.private_key,
			},
			by,
		);
		await this.check();
	}

	/** Who may sign in from now on. */
	async update(input: { who: WayIn; organization?: string }, by: { actor: string; action: "github.update"; address?: string }): Promise<void> {
		const config = this.#configured();
		const organization = orgCounts(input.who) ? await this.#organization(config, config.app.url, input.organization ?? config.organization?.login) : undefined;
		await this.use({ ...config, who: input.who, organization }, by);
		await this.check();
	}

	async #asked<T>(ask: () => Promise<T>, refused: string): Promise<T> {
		try {
			return await ask();
		} catch (error) {
			if (!(error instanceof GithubError)) throw error;
			if (error.kind === "unreachable") throw new ApiError("conflict", `${error.message}; nothing was changed`);
			throw new ApiError("bad_request", `${refused} (${error.message})`);
		}
	}

	/** The organization named, as far as the app's installation on it says. */
	async #organization(key: { private_key: string; app: { client_id: string } }, url: string, name: string | undefined): Promise<{ id: number; login: string }> {
		if (!name) throw new ApiError("bad_request", "name the organization");
		const found = await this.#asked(() => this.api.installation(key, name), "GitHub refuses the app");
		if (!found) throw new ApiError("conflict", `the app is not installed on ${name}; install it at ${url}/installations/new, then try again`);
		if (!found.permissions.members) throw new ApiError("conflict", "the app may not read members: give it the organization permission Members: read, and accept it on the installation");
		return found.account;
	}

	/** Keeps a configuration, unless it would shut out somebody who is in now. */
	async use(config: GithubConfig, by: { actor: string; action: "github.setup" | "github.configure" | "github.update"; address?: string }): Promise<void> {
		const { hub } = this.#env;
		const db = hub.store.db;
		const previous = this.#config;
		hub.change(now => {
			const today = this.#today();
			const shut = identities(db, config.server).flatMap(identity => {
				const result = settle(db, identity.member_id, config.who, now, today);
				return result === "lapsed" || result === "last_owner" ? [memberName(db, identity.member_id)] : [];
			});
			if (shut.length > 0) {
				throw new ApiError("conflict", `${shut.slice(0, 5).join(", ")}${shut.length > 5 ? ` and ${shut.length - 5} more` : ""} would lose their only way in; invite them first, or remove them`);
			}
			const open = invitesCount(config.who) ? 0 : openInvitations(db, config.server).length;
			if (open > 0) throw new ApiError("conflict", open === 1 ? "one invitation is open; withdraw it first" : `${open} invitations are open; withdraw them first`);
			audit(db, now, by.actor, by.action, config.organization ? `${config.who}, ${config.organization.login}` : config.who, { address: by.address });
		});
		writeConfig(this.#env.dir, config);
		this.#config = config;
		this.#token = undefined;
		hub.store.tx(() => {
			if (!orgCounts(config.who)) return db.run("DELETE FROM github_check");
			// What an earlier organization answered says nothing about this one.
			if (previous?.organization?.id !== config.organization?.id) db.run("DELETE FROM github_check");
			db.query("INSERT INTO github_check(id, invites) VALUES(1, ?1) ON CONFLICT(id) DO UPDATE SET invites = ?1").run(Number(invitesCount(config.who)));
		});
		this.#attempted = Number.NEGATIVE_INFINITY;
		this.#env.log(`sign-in with GitHub: ${config.who === "invited" ? "invited accounts" : config.who === "organization" ? `members of ${config.organization?.login}` : `members of ${config.organization?.login} and invited accounts`}`);
	}

	/** Turns sign-in off. Linked accounts and invitations are kept for when it is set up again. */
	disconnect(by: { actor: string; address?: string }): void {
		removeConfig(this.#env.dir);
		this.#config = undefined;
		this.#token = undefined;
		this.#flows.clear();
		this.#env.hub.store.tx(now => {
			this.#env.hub.store.db.run("DELETE FROM github_check");
			audit(this.#env.hub.store.db, now, by.actor, "github.disconnect", "github", { address: by.address });
		});
		this.#env.log("sign-in with GitHub is off");
	}

	/** The account a username names now. */
	async lookup(login: string): Promise<{ id: number; login: string; name?: string }> {
		const config = this.#configured();
		try {
			// Without an organization there is no token to ask with; GitHub answers this for anybody, sixty times an hour.
			const token = orgCounts(config.who) ? await this.#installationToken() : undefined;
			const found = await this.api.userByName(login, token);
			if (!found || found.type !== "User") throw new ApiError("not_found", `GitHub has no user ${login}`);
			return { id: found.id, login: found.login, name: found.name };
		} catch (error) {
			if (!(error instanceof GithubError)) throw error;
			throw new ApiError("conflict", `GitHub could not be asked about ${login}: ${error.message}`);
		}
	}

	// Keeping up.

	/** Suspends whoever's last reason was an invitation that has ended. */
	expire(): void {
		const { hub } = this.#env;
		const db = hub.store.db;
		const today = this.#today();
		const due = db
			.query<{ member_id: string }, [number]>("SELECT i.member_id FROM identities i JOIN members m ON m.id = i.member_id WHERE i.ends_day <= ? AND m.lapsed_at IS NULL AND m.removed_at IS NULL")
			.all(today);
		if (due.length === 0) return;
		const who = this.#config?.who ?? "both";
		// Most days whoever is due has another reason, and then nothing changes.
		if (!due.some(row => lapses(identityOf(db, row.member_id) as Identity, who, today))) return;
		const lapsed: string[] = [];
		hub.change(now => {
			for (const { member_id } of due) {
				if (settle(db, member_id, who, now, today) !== "lapsed") continue;
				lapsed.push(memberName(db, member_id));
				audit(db, now, "relay", "invite_ended", memberName(db, member_id), { person: member_id });
			}
		});
		if (lapsed.length > 0) this.#env.log(`suspended ${lapsed.join(", ")}: their invitation ended`);
	}

	/**
	 * Compares the organization's members now. Held-back people named in `allow` may be suspended. Runs one at a time.
	 */
	async check(allow: ReadonlySet<string> = new Set()): Promise<void> {
		while (this.#checking) await this.#checking;
		const config = this.#config;
		if (!config || !orgCounts(config.who)) return;
		this.#checking = this.#compare(config, allow).finally(() => {
			this.#checking = undefined;
		});
		await this.#checking;
	}

	async #compare(config: GithubConfig, allow: ReadonlySet<string>): Promise<void> {
		const { hub } = this.#env;
		const db = hub.store.db;
		const organization = config.organization;
		if (!organization) return;
		const started = hub.store.now();
		this.#attempted = started;
		const stale = () => this.#closed.signal.aborted || this.#config !== config;
		try {
			const installation = await this.#installation(config);
			if (stale()) return;
			hub.store.tx(() => db.run("UPDATE github_check SET installed = 1"));
			const made = await this.api.installationToken(config, installation);
			this.#token = { value: made.token, expires_at: made.expires_at };
			const members = await this.api.members(made.token, organization.login);
			if (members.size === 0) throw new GithubError("refused", "GitHub listed no members at all; nothing was changed");
			if (stale()) return;
			// Whoever signed in while the list was being read may be missing from it.
			const linked = identities(db, this.server).filter(identity => identity.verified_at <= started);
			const gone: Identity[] = [];
			for (const identity of linked) {
				if (identity.org_member !== 1 || members.has(identity.subject)) continue;
				// The list may have shifted between its pages, so each one missing is asked about on their own.
				const account = await this.api.userById(identity.subject, made.token);
				const membership = account && (await this.api.membership(made.token, organization.login, account.login));
				if (membership && membership.organization !== organization.id) throw new GithubError("refused", `${organization.login} is now another organization than the one this relay was set up with`);
				if (membership?.state !== "active" || membership.user !== identity.subject) gone.push(identity);
			}
			if (stale()) return;
			this.#apply(config.who, members, linked, gone, allow, started);
			this.#failed = false;
		} catch (error) {
			if (!(error instanceof GithubError)) throw error;
			if (stale()) return;
			this.#failed = true;
			this.#report(error.message);
		}
	}

	/** A comparison that did not finish: the problem is kept, and said once. */
	#report(problem: string): void {
		const { hub } = this.#env;
		const db = hub.store.db;
		hub.store.tx(now => {
			const before = db.query<{ problem: string | null }, []>("SELECT problem FROM github_check").get()?.problem;
			db.query("UPDATE github_check SET checked_at = ?, problem = ?").run(now, problem);
			if (before === problem) return;
			audit(db, now, "relay", "github.check", problem, { refused: true });
			this.#env.log(`GitHub comparison: ${problem}`);
		});
	}

	#apply(who: WayIn, members: ReadonlyMap<number, string>, linked: readonly Identity[], gone: readonly Identity[], allow: ReadonlySet<string>, started: number): void {
		const { hub } = this.#env;
		const db = hub.store.db;
		const said: string[] = [];
		hub.change(now => {
			const today = this.#today();
			const fresh = (identity: Identity) => {
				const found = identityByAccount(db, identity.server, identity.subject);
				return found && found.verified_at <= started ? found : undefined;
			};
			for (const each of linked) {
				const login = members.get(each.subject);
				const identity = login === undefined ? undefined : fresh(each);
				if (!identity || login === undefined) continue;
				db.query("UPDATE identities SET org_member = 1, login = ?, verified_at = ? WHERE member_id = ?").run(login, now, identity.member_id);
				if (settle(db, identity.member_id, who, now, today) !== "lifted") continue;
				audit(db, now, "relay", "back_in_org", memberName(db, identity.member_id), { person: identity.member_id });
				said.push(`${memberName(db, identity.member_id)} is a member again`);
			}
			const leaving = gone.flatMap(each => fresh(each) ?? []);
			const doomed = new Set(leaving.filter(identity => lapses({ ...identity, org_member: 0 }, who, today)).map(identity => identity.member_id));
			const unasked = [...doomed].filter(id => !allow.has(id));
			// An owner, or many at once, is more likely a mistake at GitHub or here than the truth.
			const stop = unasked.length > MAX_AT_ONCE || unasked.some(id => anyMember(db, id)?.role === "owner");
			const held: string[] = [];
			let owner: string | undefined;
			for (const identity of leaving) {
				const id = identity.member_id;
				if (stop && doomed.has(id) && !allow.has(id)) {
					held.push(id);
					continue;
				}
				db.query("UPDATE identities SET org_member = 0 WHERE member_id = ?").run(id);
				const result = settle(db, id, who, now, today);
				if (result === "lapsed") {
					audit(db, now, "relay", "not_in_org", memberName(db, id), { person: id });
					said.push(`suspended ${memberName(db, id)}: not in the organization`);
				} else if (result === "last_owner") {
					db.query("UPDATE identities SET org_member = 1 WHERE member_id = ?").run(id);
					owner = memberName(db, id);
					held.push(id);
				}
			}
			const names = held.map(id => memberName(db, id));
			const problem =
				held.length === 0
					? null
					: owner !== undefined && held.length === 1
						? `${owner} is not a member any more but is the only owner; make somebody else an owner first`
						: `${names.join(", ")}: not members any more, and not suspended, because an owner or more than ${MAX_AT_ONCE} people would be at once. Check the organization, then confirm`;
			const before = db.query<{ problem: string | null }, []>("SELECT problem FROM github_check").get()?.problem;
			db.query("UPDATE github_check SET checked_at = ?, ok_at = ?, problem = ?, held_back = ?, restored = 0").run(now, now, problem, JSON.stringify(held));
			if (problem !== null && problem !== before) {
				audit(db, now, "relay", "github.check", problem, { refused: true });
				said.push(problem);
			}
		});
		for (const line of said) this.#env.log(`GitHub comparison: ${line}`);
	}

	/** Runs what is due. */
	tick(): void {
		const now = this.#env.hub.store.now();
		if (now - this.#expired >= MINUTE) {
			this.#expired = now;
			this.expire();
		}
		const config = this.#config;
		if (config && orgCounts(config.who) && !this.#checking && now - this.#attempted >= (this.#failed ? MINUTE : HOUR)) {
			void this.check().catch(error => this.#env.log(`GitHub comparison failed: ${error instanceof Error ? error.message : String(error)}`));
		}
	}
}
