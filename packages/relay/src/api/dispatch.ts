/**
 * Every operation passes here, from the network and from the command line alike: who may, on whom, with what input,
 * and what may leave. A handler checks only what depends on the directory's state.
 */
import { ApiError, BadInput, type Input, type OperationId, type Operation, operations, type Output, type ProblemCode, type Shape } from "@omp-mesh/api";
import { anyMember, audit, deviceById, type MemberRow } from "../store/directory";
import { actorOf, type Browser, type Caller, type Ctx, type Env, type Handlers, guardTarget, passkeyRequired, rank, requireFresh } from "./context";
import { github } from "./github";
import { keyById, keys } from "./keys";
import { machines } from "./machines";
import { passkeys } from "./passkeys";
import { metrics } from "./metrics";
import { people } from "./people";
import { projects } from "./projects";
import { records } from "./records";
import { session } from "./session";
import { system } from "./system";
import { teams } from "./teams";

// A missing handler does not compile.
const handlers: Handlers<OperationId> = { ...session, ...people, ...teams, ...projects, ...machines, ...records, ...keys, ...system, ...metrics, ...github, ...passkeys };

function permit(env: Env, op: Operation<Shape, unknown>, caller: Caller): void {
	if (caller.kind === "cli" || op.role === "anyone") return;
	if (caller.kind === "stranger") throw new ApiError("unauthorized", "sign in, or give a service key");
	if (caller.kind === "key") {
		if (!op.scope || op.role === "owner") throw new ApiError("forbidden", "no service key may do this");
		if (!caller.scopes.includes(op.scope)) throw new ApiError("forbidden", `the key lacks the scope ${op.scope}`);
		return;
	}
	if (rank(caller.member.role) >= rank(op.role)) return;
	// Whose own role would do is told what is missing.
	throw rank(caller.held) >= rank(op.role) ? passkeyRequired(env) : new ApiError("forbidden", `only an ${op.role} may do this`);
}

/** See `Target` in the table: what an admin or a key may not do to an admin or owner. */
function permitTarget(ctx: Ctx, op: Operation<Shape, unknown>, input: object): void {
	const { caller, db } = ctx;
	if (!op.target || caller.kind === "cli") return;
	const id: unknown = Reflect.get(input, op.target);
	if (typeof id !== "string") return;
	const memberId = op.target === "person" ? id : op.target === "machine" ? deviceById(db, id)?.member_id : keyById(ctx, id)?.maker;
	const whom: MemberRow | undefined = memberId === undefined ? undefined : anyMember(db, memberId);
	// What is not there, the handler says.
	if (!whom) return;
	// Keys rank below admins, so another admin may take one over or end it; an owner's stays the owner's.
	if (op.target === "key" && caller.kind === "person" && whom.role === "admin") return;
	guardTarget(caller, whom);
}

/** Refusals that say somebody tried what they may not. */
const REFUSALS: { [K in ProblemCode]?: true } = { forbidden: true, fresh_sign_in: true, passkey_required: true };

export interface Answer<K extends OperationId> {
	output: Output<K>;
	/** A new session's token, or null to end the browser's. */
	cookie?: string | null;
	flow?: string;
}

export async function dispatch<K extends OperationId>(env: Env, caller: Caller, id: K, input: unknown, browser: Browser = {}): Promise<Answer<K>> {
	const op: Operation<Shape, unknown> = operations[id];
	const ctx: Ctx = { ...env, ...browser, db: env.hub.store.db, caller, operation: id };
	let target = "";
	try {
		permit(env, op, caller);
		if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ApiError("bad_request", "the input must be an object");
		const extra = Object.keys(input).find(field => !Object.hasOwn(op.input.shape, field));
		if (extra !== undefined) throw new ApiError("bad_request", `there is no field ${extra}`);
		let checked: object;
		try {
			checked = op.input(input);
		} catch (error) {
			if (error instanceof BadInput) throw new ApiError("bad_request", error.message);
			throw error;
		}
		const about: unknown = Reflect.get(checked, op.target ?? "project") ?? Reflect.get(checked, "team");
		target = typeof about === "string" ? about : "";
		permitTarget(ctx, op, checked);
		if (op.fresh === true) requireFresh(ctx);
		// The table is what ties an operation to its input's type, which the compiler cannot follow through `K`.
		const handler = handlers[id] as (ctx: Ctx, input: Input<K>) => Output<K> | Promise<Output<K>>;
		const output = await handler(ctx, checked as Input<K>);
		// Only what the table names leaves the relay.
		return { output: op.output(output) as Output<K>, cookie: ctx.cookie, flow: ctx.flow };
	} catch (error) {
		// Refused tries to change something are what an audit is read for.
		if (error instanceof ApiError && Object.hasOwn(REFUSALS, error.code) && op.method !== "GET" && (caller.kind === "person" || caller.kind === "key")) {
			env.hub.store.tx(now => audit(env.hub.store.db, now, actorOf(caller), id, target, { address: caller.address, refused: true }));
		}
		throw error;
	}
}
