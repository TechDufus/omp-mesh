/** What a handler is given: the relay, who is asking, and the checks and records every handler makes the same way. */
import type { Database } from "bun:sqlite";
import { ApiError, type Input, type OperationId, type Output, type Role, type Scope } from "@omp-mesh/api";
import { isMisleadingName, sha256 } from "@omp-mesh/protocol";
import { confirmedAt } from "../passkey/policy";
import type { GithubSignIn } from "../github/service";
import type { Hub } from "../hub";
import type { Passkeys } from "../passkey/policy";
import type { UpdateChecker } from "../updates";
import type { SessionRow } from "./session";
import { anyMember, audit, type MemberRow } from "../store/directory";

/** A sign-in younger than this may give rights, make keys and join codes. */
export const FRESH_MS = 15 * 60_000;

export type Caller =
	/** The relay's own command line, which stands above every role. */
	| { kind: "cli" }
	/**
	 * `member.role` is what the session may do now, which is what every check reads; `held` is the person's own role. An
	 * owner or admin who has not confirmed with a passkey has `member` there.
	 */
	| { kind: "person"; member: MemberRow; held: Role; session: SessionRow; address?: string }
	| { kind: "key"; id: string; scopes: Scope[]; address?: string }
	| { kind: "stranger"; address?: string };

/** What the relay was started with. */
export interface Env {
	hub: Hub;
	dir: string;
	/** `https://…` as people's browsers reach the relay, when the operator said. */
	publicUrl?: string;
	/** `wss://…` or a loopback `ws://…` as machines reach it, when that is known. */
	codeUrl?: string;
	startedAt: number;
	github: GithubSignIn;
	passkeys: Passkeys;
	updates: UpdateChecker;
}

/** What only a browser's request carries. */
export interface Browser {
	/** The `Origin` of a request that changes something; it has been checked against the relay's own. */
	origin?: string;
	userAgent?: string;
	/** The cookie that ties this browser to the visits to GitHub it began. */
	visit?: string;
}

export interface Ctx extends Env, Browser {
	db: Database;
	caller: Caller;
	operation: OperationId;
	/** Set by the session operations: a new session's token, or null to end the browser's. */
	cookie?: string | null;
	/** Set when the browser is about to go to GitHub: what ties its return to it. */
	flow?: string;
}

export type Handlers<K extends OperationId> = { [Id in K]: (ctx: Ctx, input: Input<Id>) => Output<Id> | Promise<Output<Id>> };

/** How the audit log knows the caller: see `actorLabel`. */
export function actorOf(caller: Caller): string {
	return caller.kind === "person" ? caller.member.id : caller.kind === "key" ? caller.id : caller.kind === "cli" ? "cli" : "stranger";
}

/** Notes what was done. Call inside the transaction that does it. */
export function record(ctx: Ctx, target: string, person?: string): void {
	audit(ctx.db, ctx.hub.store.now(), actorOf(ctx.caller), ctx.operation, target, { person, address: ctx.caller.kind === "cli" ? undefined : ctx.caller.address });
}

/** The signed-in person, for what only a person can do. */
export function signedIn(ctx: Ctx): Extract<Caller, { kind: "person" }> {
	if (ctx.caller.kind !== "person") throw new ApiError("conflict", "this needs a person who signed in; use the console");
	return ctx.caller;
}

/** Admins, service keys and the command line see the whole directory. */
export function seesAll(caller: Caller): boolean {
	return caller.kind === "cli" || caller.kind === "key" || (caller.kind === "person" && caller.member.role !== "member");
}

export function requireFresh(ctx: Ctx): void {
	const { caller, passkeys } = ctx;
	if (caller.kind !== "person" || ctx.hub.store.now() - passkeys.freshFrom(caller.session, caller.held) < FRESH_MS) return;
	if (passkeys.needed(caller.held)) {
		throw confirmedAt(caller.session) === undefined
			? passkeyRequired(ctx)
			: new ApiError("fresh_sign_in", "you confirmed with your passkey more than 15 minutes ago; confirm again");
	}
	const how = ctx.github.config ? "sign in with GitHub again" : "run `omp-mesh-relay console` on the relay's machine for a new link";
	throw new ApiError("fresh_sign_in", `you signed in more than 15 minutes ago; ${how}`);
}

/** What an owner or admin is told until they have confirmed. */
export function passkeyRequired(ctx: Pick<Ctx, "passkeys">): ApiError {
	const way = ctx.passkeys.rp
		? "confirm with your passkey; without one, ask an owner for a code, or an owner runs `omp-mesh-relay console` on the relay's machine"
		: "this relay has no address passkeys work at (start it with `--public-url https://…`); meanwhile an owner runs `omp-mesh-relay console`";
	return new ApiError("passkey_required", `owners and admins confirm with a passkey here: ${way}`);
}

export function found<T>(row: T | undefined, what: string): T {
	if (row === undefined) throw new ApiError("not_found", `there is no such ${what}`);
	return row;
}

/** For a new name, which must not read like what the audit log calls somebody who is not a person. */
export function plainName(name: string): void {
	if (isMisleadingName(name)) throw new ApiError("bad_request", `${name} reads like what the audit log calls somebody who is not a person; choose another name`);
}

/** A person of the directory who was not removed. */
export function present(ctx: Ctx, id: string): MemberRow {
	const member = found(anyMember(ctx.db, id), "person");
	if (member.removed_at !== null) throw new ApiError("conflict", `${member.name} was removed; restore them first`);
	return member;
}

export function sameVersion(row: { version: number }, seen: number): void {
	if (row.version !== seen) throw new ApiError("version_mismatch", `it is at version ${row.version}, you saw ${seen}; read it again and repeat your change`);
}

/**
 * Inside the creating transaction. True when `id` already made exactly this, so the answer is what was made then; an
 * id used for anything else is refused. `taken` says whether a row without such a record has the id.
 */
export function repeated(ctx: Ctx, id: string, input: object, taken: boolean): boolean {
	const hash = sha256(JSON.stringify([ctx.operation, input]));
	const known = ctx.db.query<{ input_hash: string }, [string]>("SELECT input_hash FROM creations WHERE id = ?").get(id);
	if (known ? known.input_hash !== hash : taken) throw new ApiError("id_conflict", "this id was used for something else; make a new one");
	if (known) return true;
	ctx.db.query("INSERT INTO creations(id, input_hash, at) VALUES(?, ?, ?)").run(id, hash, ctx.hub.store.now());
	return false;
}

/** What an admin or a key may not do to an admin or owner; anyone may act on themselves where the role allows at all. */
export function guardTarget(caller: Caller, whom: MemberRow): void {
	if (caller.kind === "cli" || whom.role === "member") return;
	if (caller.kind === "person" && (caller.member.role === "owner" || caller.member.id === whom.id)) return;
	throw new ApiError("forbidden", `only an owner may do this to an ${whom.role}`);
}

/** Roles from the least. */
export const rank = (role: Role): number => (role === "owner" ? 2 : role === "admin" ? 1 : 0);
