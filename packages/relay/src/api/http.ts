/**
 * The API and the console over HTTP: who is asking, whether this site may ask, the input taken apart from the request,
 * and errors as problem documents. `/v1/connect` is not here: machines sign what they send and cookies mean nothing
 * to it.
 */
import { API_BASE, ApiError, type MetricsReport, type MetricsTable, OPERATION_IDS, type Operation, type OperationId, operations, pathFields, type Problem, PROBLEMS, type Shape } from "@omp-mesh/api";
import { consoleFiles } from "@omp-mesh/console";
import { MINUTE, sha256 } from "@omp-mesh/protocol";
import { SourceLimiter } from "../limiter";
import { audit } from "../store/directory";
import type { Caller, Env } from "./context";
import { csvOf } from "./csv";
import { type Answer, dispatch } from "./dispatch";
import { KEY_PREFIX } from "./keys";
import { SESSION_MS, sessionOf } from "./session";

/** `__Host-` ties a cookie to one secure origin; a browser refuses it over plain HTTP, which only loopback serves. */
const SECURE_COOKIE = "__Host-mesh_session";
const PLAIN_COOKIE = "mesh_session";
const REQUESTS_PER_MINUTE = 600;
export const MAX_REQUEST_BYTES = 128 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
	"content-security-policy": "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "no-referrer",
	"cross-origin-opener-policy": "same-origin",
	"cross-origin-resource-policy": "same-origin",
};

export function isLoopback(host: string): boolean {
	return host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

interface Route {
	id: OperationId;
	op: Operation<Shape, unknown>;
	pattern: RegExp;
}

const ROUTES: Route[] = OPERATION_IDS.map(id => {
	const op: Operation<Shape, unknown> = operations[id];
	return { id, op, pattern: new RegExp(`^${API_BASE}${op.path.replace(/\{\w+\}/g, "([^/]+)")}$`) };
});

export interface WebOptions {
	env: Env;
	/** The relay ends TLS itself. */
	tls: boolean;
	log: (line: string) => void;
}

function cookieOf(header: string | null, names: readonly string[]): string | undefined {
	const cookies = new Map(
		(header ?? "").split(";").map(part => {
			const at = part.indexOf("=");
			return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
		}),
	);
	for (const name of names) {
		const found = cookies.get(name);
		if (found) return found;
	}
	return undefined;
}

/** A query's text as the type the operation takes. What does not read as one is left for the check to refuse. */
function fromQuery(op: Operation<Shape, unknown>, name: string, value: string): unknown {
	const type = Object.hasOwn(op.input.shape, name) ? op.input.shape[name].schema.type : undefined;
	if (type === "integer") return /^\d+$/.test(value) ? Number(value) : value;
	if (type === "boolean") return value === "true" ? true : value === "false" ? false : value;
	return value;
}

async function inputOf(request: Request, url: URL, { op, pattern }: Route): Promise<Record<string, unknown>> {
	let input: Record<string, unknown> = {};
	if (request.method === "GET" || request.method === "DELETE") {
		for (const [name, value] of url.searchParams) input[name] = fromQuery(op, name, value);
	} else {
		const text = await request.text();
		if (text) {
			if (!request.headers.get("content-type")?.startsWith("application/json")) throw new ApiError("bad_request", "send the body as application/json");
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				throw new ApiError("bad_request", "the body is not JSON");
			}
			if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiError("bad_request", "the body must be an object");
			input = { ...body };
		}
	}
	const captured = pattern.exec(url.pathname) ?? [];
	for (const [i, field] of pathFields(op.path).entries()) {
		try {
			input[field] = decodeURIComponent(captured[i + 1]);
		} catch {
			throw new ApiError("bad_request", `${field} is not valid`);
		}
	}
	if (op.versioned) {
		const version = /^"?([0-9]{1,15})"?$/.exec(request.headers.get("if-match") ?? "")?.[1];
		if (version === undefined) throw new ApiError("version_required", 'name the version you saw: `If-Match: "<version>"`');
		input.version = Number(version);
	}
	if (op.creates) {
		const id = request.headers.get("idempotency-key");
		if (!id) throw new ApiError("bad_request", "give an `Idempotency-Key` header with a new UUID; it becomes the id");
		input.id = id;
	}
	return input;
}

function problem(error: ApiError, headers: Headers): Response {
	const body: Problem = { type: "about:blank", title: PROBLEMS[error.code].title, status: error.status, code: error.code, detail: error.message };
	headers.set("content-type", "application/problem+json");
	return new Response(JSON.stringify(body), { status: error.status, headers });
}

/** Requests of one account in the running minute. */
class AccountLimiter {
	#since = 0;
	#counts = new Map<string, number>();

	take(account: string, now: number): boolean {
		if (now - this.#since >= MINUTE) {
			this.#since = now;
			this.#counts.clear();
		}
		const count = (this.#counts.get(account) ?? 0) + 1;
		this.#counts.set(account, count);
		return count <= REQUESTS_PER_MINUTE;
	}
}

export function createWeb({ env, tls, log }: WebOptions): (request: Request, source: string) => Promise<Response> {
	const files = consoleFiles();
	const { hub } = env;
	const db = hub.store.db;
	const failures = new SourceLimiter();
	const accounts = new AccountLimiter();
	const publicOrigin = env.publicUrl;
	const publicSecure = publicOrigin?.startsWith("https://") ?? false;
	const publicHost = publicOrigin ? new URL(publicOrigin).host : undefined;

	/** The configured address, or this machine's own by the name the browser used for it. */
	const ownOrigin = (origin: string | null, host: string | null): boolean =>
		origin !== null &&
		(origin === publicOrigin || (host !== null && isLoopback(new URL(`http://${host}`).hostname) && origin === `${tls ? "https" : "http"}://${host}`));

	/** A service key, or nothing. */
	const keyCaller = (authorization: string, address: string): Caller => {
		const now = hub.store.now();
		if (failures.blockedFor(address, now) > 0) throw new ApiError("rate_limited", "too many failed sign-ins from this address; wait a minute");
		const secret = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
		const key = secret.startsWith(KEY_PREFIX)
			? db
					.query<{ id: string; scopes: string; last_used_at: number | null }, [string, number]>(
						`SELECT k.id, k.scopes, k.last_used_at FROM service_keys k JOIN members m ON m.id = k.maker
						 WHERE k.hash = ? AND k.revoked_at IS NULL AND k.expires_at > ? AND m.removed_at IS NULL AND m.suspended_at IS NULL AND m.role <> 'member'`,
					)
					.get(sha256(secret), now)
			: null;
		if (!key) {
			failures.fail(address, now);
			throw new ApiError("unauthorized", "this key is not valid any more");
		}
		if (now - (key.last_used_at ?? 0) >= MINUTE) db.query("UPDATE service_keys SET last_used_at = ? WHERE id = ?").run(now, key.id);
		return { kind: "key", id: key.id, scopes: JSON.parse(key.scopes), address };
	};

	const callerOf = (request: Request, host: string | null, address: string): Caller => {
		const authorization = request.headers.get("authorization");
		if (authorization !== null) return keyCaller(authorization, address);
		// Over the public address only the cookie a browser keeps to that origin counts.
		const token = cookieOf(request.headers.get("cookie"), publicSecure && host === publicHost ? [SECURE_COOKIE] : [SECURE_COOKIE, PLAIN_COOKIE]);
		const session = token === undefined ? undefined : sessionOf({ db, hub }, token);
		const member = session && db.query<Extract<Caller, { kind: "person" }>["member"], [string]>("SELECT id, name, role, created_at, removed_at, suspended_at, version FROM members WHERE id = ?").get(session.member_id);
		return session && member ? { kind: "person", member, session, address } : { kind: "stranger", address };
	};

	const api = async (request: Request, url: URL, address: string): Promise<Response> => {
		const headers = new Headers(SECURITY_HEADERS);
		headers.set("cache-control", "no-store");
		try {
			if (hub.stopped) throw new ApiError("internal", "the relay is stopping; try again in a moment");
			const route = ROUTES.find(each => each.op.method === request.method && each.pattern.test(url.pathname));
			if (!route) throw new ApiError("not_found", "there is no such operation; docs/api.md lists them");
			const host = request.headers.get("host");
			const origin = request.headers.get("origin");
			const caller = callerOf(request, host, address);
			const changes = request.method !== "GET";
			// A browser sends its cookie along by itself, so a change must also come from the console's own page.
			if (changes && caller.kind !== "key" && !ownOrigin(origin, host)) {
				throw new ApiError("wrong_origin", "open the console at the address the relay was started with, or on its own machine");
			}
			const now = hub.store.now();
			if (caller.kind === "stranger" && failures.blockedFor(address, now) > 0) throw new ApiError("rate_limited", "too many failed sign-ins from this address; wait a minute");
			const account = caller.kind === "key" ? caller.id : caller.kind === "person" ? caller.member.id : undefined;
			if (account !== undefined && !accounts.take(account, now)) throw new ApiError("rate_limited", "too many requests; wait a minute");
			const input = await inputOf(request, url, route);
			let answer: Answer<OperationId>;
			try {
				answer = await dispatch(env, caller, route.id, input);
			} catch (error) {
				if (route.id === "session.open" && error instanceof ApiError) {
					failures.fail(address, now);
					hub.store.tx(at => audit(db, at, "stranger", route.id, "a console link", { address, refused: true }));
				}
				throw error;
			}
			if (answer.cookie !== undefined) {
				const secure = tls || (origin?.startsWith("https://") ?? false);
				const name = secure ? SECURE_COOKIE : PLAIN_COOKIE;
				const life = answer.cookie === null ? 0 : SESSION_MS / 1000;
				headers.append("set-cookie", `${name}=${answer.cookie ?? ""}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${life}${secure ? "; Secure" : ""}`);
			}
			const { output } = answer;
			if (route.op.lines) {
				headers.set("content-type", "application/x-ndjson");
				headers.set("content-disposition", 'attachment; filename="audit.ndjson"');
				return new Response(String(output), { headers });
			}
			if (route.op.csv && input.format === "csv") {
				headers.set("content-type", "text/csv; charset=utf-8");
				headers.set("content-disposition", `attachment; filename="${route.id.replace(".", "-")}.csv"`);
				// An operation marked `csv` answers with a report or a table.
				return new Response(csvOf(output as MetricsReport | MetricsTable, input.group_by), { headers });
			}
			const version: unknown = typeof output === "object" && output !== null ? Reflect.get(output, "version") : undefined;
			if (typeof version === "number") headers.set("etag", `"${version}"`);
			headers.set("content-type", "application/json");
			return new Response(JSON.stringify(output), { headers });
		} catch (error) {
			if (error instanceof ApiError) return problem(error, headers);
			log(`${request.method} ${url.pathname} failed: ${error instanceof Error ? error.message : String(error)}`);
			return problem(new ApiError("internal", "the relay failed; its log says why"), headers);
		}
	};

	return async (request, source) => {
		const url = new URL(request.url);
		if (url.pathname.startsWith(`${API_BASE}/`)) return api(request, url, source);
		const file = request.method === "GET" || request.method === "HEAD" ? files.get(url.pathname) : undefined;
		if (!file) return new Response("not found\n", { status: 404, headers: SECURITY_HEADERS });
		return new Response(file.body, {
			headers: {
				...SECURITY_HEADERS,
				"content-type": file.type,
				"cache-control": file.immutable ? "public, max-age=31536000, immutable" : "no-cache",
				...(publicSecure && { "strict-transport-security": "max-age=31536000" }),
			},
		});
	};
}
