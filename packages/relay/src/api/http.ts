/**
 * The API, the console and the visits to GitHub over HTTP: who is asking, whether this site may ask, how often, the
 * input taken apart from the request, and errors as problem documents. `/v1/connect` is not here: machines sign what
 * they send and cookies mean nothing to it.
 *
 * Without signing in, a browser reaches the console's files, `/healthz`, what the sign-in page shows, the start and
 * end of a sign-in and the command line's one-time link, and nothing that tells whether a person or a project exists.
 */
import { API_BASE, ApiError, type MetricsReport, type MetricsTable, OPERATION_IDS, type Operation, type OperationId, operations, pathFields, PERSON_HEADER, type Problem, PROBLEMS, type Shape } from "@omp-mesh/api";
import { consoleFiles, consolePage } from "@omp-mesh/console";
import { MINUTE, sha256 } from "@omp-mesh/protocol";
import { FLOW_COOKIE, FLOW_COOKIE_SECONDS, type Finished, type Registration } from "../github/service";
import { SourceLimiter, Throttle } from "../limiter";
import { MEMBER, memberById } from "../store/directory";
import type { Browser, Caller, Env } from "./context";
import { csvOf } from "./csv";
import { type Answer, dispatch } from "./dispatch";
import { KEY_PREFIX } from "./keys";
import { SESSION_MS, type SessionRow, sessionOf } from "./session";

/** `__Host-` ties a cookie to one secure origin; a browser refuses it over plain HTTP, which only loopback serves. */
const SESSION_COOKIE = "mesh_session";
const HOST_PREFIX = "__Host-";
const REQUESTS_PER_MINUTE = 600;
/** What whoever has not signed in may ask in a minute: from one address, and all of them together. */
const STRANGER = { perSource: 300, inAll: 3000 };
const SIGN_IN_STARTS = { perSource: 20, inAll: 300 };
const SIGN_IN_ENDS_PER_SOURCE = 30;
export const MAX_REQUEST_BYTES = 128 * 1024;

const GITHUB_PAGES: Record<string, true> = { "/github/register": true, "/github/callback": true, "/github/setup": true, "/github/installed": true };

/** Never turned away by the limit on an account's requests: whoever wants out gets out. */
const SIGNING_OUT: { [K in OperationId]?: true } = { "session.close": true, "me.endSession": true, "me.endOtherSessions": true, "sessions.endAll": true };

const PERMISSIONS = [
	"accelerometer",
	"autoplay",
	"camera",
	"clipboard-read",
	"display-capture",
	"encrypted-media",
	"fullscreen",
	"geolocation",
	"gyroscope",
	"hid",
	"idle-detection",
	"magnetometer",
	"microphone",
	"midi",
	"payment",
	"screen-wake-lock",
	"serial",
	"usb",
	"xr-spatial-tracking",
];

const SECURITY_HEADERS: Record<string, string> = {
	"content-security-policy":
		"default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
	// The console uses the clipboard for its copy buttons and passkeys for confirming; nothing else.
	"permissions-policy": [...PERMISSIONS.map(feature => `${feature}=()`), "clipboard-write=(self)", "publickey-credentials-create=(self)", "publickey-credentials-get=(self)"].join(", "),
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

/** Text as the content of an HTML attribute. */
const escaped = (text: string): string => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** The last step before GitHub. Only this page may send a form there, so the console cannot show it itself. */
function registrationCard({ action, manifest, name, who, organization }: Registration): string {
	const organizationName = organization === undefined ? "" : escaped(organization);
	const letIn = who === "invited" ? "Only people you invite" : who === "organization" ? `Members of ${organizationName}` : `Members of ${organizationName}, and people you invite`;
	return `<main class="door">
<div class="door-mark"><img src="/assets/favicon.svg" alt=""><span>omp / mesh</span></div>
<h1>Create your GitHub app</h1>
<p class="muted">It lets people sign in here with GitHub. The next page is filled in already: check the name, press the button there, and you come back here.</p>
<dl class="door-facts">
<dt>Name</dt><dd>${escaped(name)}</dd>
<dt>Gets in</dt><dd>${letIn}</dd>
<dt>Can read</dt><dd>${organizationName ? `Who is a member of ${organizationName}` : "Only who signs in"}</dd>
<dt>Your code</dt><dd>No access</dd>
</dl>
<form method="post" action="${escaped(action)}" class="door-foot"><input type="hidden" name="manifest" value="${escaped(manifest)}"><a class="btn" href="/#/settings">Cancel</a><button type="submit" class="btn btn-primary" autofocus>Continue to GitHub</button></form>
</main>`;
}

export function createWeb({ env, tls, log }: WebOptions): (request: Request, source: string) => Promise<Response> {
	const rawFiles = consoleFiles();
	// Pre-compress console assets once at startup for zero-CPU gzip transfer and ETag revalidation.
	const files = new Map<string, { raw: BodyInit; gzip?: Uint8Array<ArrayBuffer>; type: string; immutable: boolean; etag: string }>();
	for (const [path, file] of rawFiles) {
		const bytes = typeof file.body === "string" ? Buffer.from(file.body) : Buffer.from(file.body);
		const gzip = bytes.byteLength >= 1024 ? new Uint8Array(Bun.gzipSync(bytes, { level: 6 })) : undefined;
		const etag = `"${sha256(bytes.toString("base64")).slice(0, 16)}"`;
		files.set(path, { raw: file.body, gzip, type: file.type, immutable: file.immutable, etag });
	}
	const { hub, github } = env;
	const db = hub.store.db;
	const failures = new SourceLimiter();
	const accounts = new Throttle(REQUESTS_PER_MINUTE);
	const strangers = new Throttle(STRANGER.perSource, STRANGER.inAll);
	const starts = new Throttle(SIGN_IN_STARTS.perSource, SIGN_IN_STARTS.inAll);
	const ends = new Throttle(SIGN_IN_ENDS_PER_SOURCE);
	const publicOrigin = env.publicUrl;
	const publicSecure = publicOrigin?.startsWith("https://") ?? false;
	const publicHost = publicOrigin ? new URL(publicOrigin).host : undefined;
	const always = { ...SECURITY_HEADERS, ...(publicSecure && { "strict-transport-security": "max-age=31536000" }) };
	// Cookies are not kept apart by port, so relays that share a host name each need their own names.
	const mark = hub.key.publicKey.slice(0, 8);
	const sessionCookie = `${SESSION_COOKIE}_${mark}`;
	const flowCookie = `${FLOW_COOKIE}_${mark}`;

	/**
	 * The configured address. This machine's own name too, by which the browser came, only while there is no https
	 * public address, where the command line's link has no other; and never for a request a proxy says it passed on.
	 */
	const ownOrigin = (request: Request): boolean => {
		const origin = request.headers.get("origin");
		if (origin === null) return false;
		if (origin === publicOrigin) return true;
		const host = request.headers.get("host");
		if (publicSecure || host === null || request.headers.has("x-forwarded-for")) return false;
		const parsed = URL.parse(`http://${host}`);
		return parsed !== null && isLoopback(parsed.hostname) && origin === `${tls ? "https" : "http"}://${host}`;
	};

	/** Came over the public https address: by its `Host`, or through a proxy, whatever it made of the `Host`. */
	const isPublic = (request: Request): boolean => publicSecure && (request.headers.has("x-forwarded-for") || request.headers.get("host") === publicHost);

	/** A loopback name that is not the public one, on a relay with an https public address. */
	const strayLoopback = (host: string | null): boolean => publicSecure && host !== publicHost && isLoopback(URL.parse(`http://${host}`)?.hostname ?? "");

	/** Over the public address only the cookie a browser keeps to that origin counts. */
	const cookie = (request: Request, name: string): string | undefined =>
		cookieOf(request.headers.get("cookie"), isPublic(request) ? [`${HOST_PREFIX}${name}`] : [`${HOST_PREFIX}${name}`, name]);

	const setCookie = (headers: Headers, name: string, value: string | null, seconds: number, secure: boolean): void => {
		headers.append(
			"set-cookie",
			`${secure ? HOST_PREFIX : ""}${name}=${value ?? ""}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value === null ? 0 : seconds}${secure ? "; Secure" : ""}`,
		);
	};

	const sessionIn = (request: Request): SessionRow | undefined => {
		// A session from before the names were the relay's own has the plain one, until it ends.
		const token = cookie(request, sessionCookie) ?? cookie(request, SESSION_COOKIE);
		return token === undefined ? undefined : sessionOf({ db, hub }, token);
	};

	/** A service key, or nothing. */
	const keyCaller = (authorization: string, address: string): Caller => {
		const now = hub.store.now();
		if (failures.blockedFor(address, now) > 0) throw new ApiError("rate_limited", "too many failed sign-ins from this address; wait a minute");
		const secret = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
		// Looked up by its hash, so that how long the answer takes says nothing about the secret.
		const key = secret.startsWith(KEY_PREFIX)
			? db
					.query<{ id: string; scopes: string; last_used_at: number | null }, [string, number]>(
						`SELECT k.id, k.scopes, k.last_used_at FROM service_keys k JOIN members m ON m.id = k.maker
						 WHERE k.hash = ? AND k.revoked_at IS NULL AND k.expires_at > ? AND m.removed_at IS NULL AND m.suspended_at IS NULL AND m.lapsed_at IS NULL AND m.role <> 'member'`,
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

	const callerOf = (request: Request, address: string): Caller => {
		const authorization = request.headers.get("authorization");
		if (authorization !== null) return keyCaller(authorization, address);
		const session = sessionIn(request);
		const row = session && db.query<Extract<Caller, { kind: "person" }>["member"], [string]>(`${MEMBER} WHERE id = ?`).get(session.member_id);
		if (!session || !row) return { kind: "stranger", address };
		// The one place a session's rights are decided: every check reads them from here.
		return { kind: "person", member: { ...row, role: env.passkeys.rights(session, row.role) }, held: row.role, session, address };
	};

	/** Counts a request of somebody who has not signed in; whoever has is never turned away for what strangers do. */
	const admit = (request: Request, address: string): boolean => sessionIn(request) !== undefined || strangers.take(address, hub.store.now());

	const api = async (request: Request, url: URL, address: string): Promise<Response> => {
		const headers = new Headers(always);
		headers.set("cache-control", "no-store");
		try {
			if (hub.stopped) throw new ApiError("internal", "the relay is stopping; try again in a moment");
			const route = ROUTES.find(each => each.op.method === request.method && each.pattern.test(url.pathname));
			const origin = request.headers.get("origin");
			const caller = callerOf(request, address);
			const now = hub.store.now();
			if (caller.kind === "stranger" && !strangers.take(address, now)) throw new ApiError("rate_limited", "too many requests; wait a minute");
			// A page shows one person and must not act as another, which another tab may have signed in meanwhile.
			const shown = request.headers.get(PERSON_HEADER);
			if (shown !== null && caller.kind === "person" && shown !== caller.member.id) {
				throw new ApiError("other_person", `this browser is now signed in as ${caller.member.name}; load the page again`);
			}
			if (!route) throw new ApiError("not_found", "there is no such operation; docs/api.md lists them");
			// Before anything of the request is read: without signing in there is nothing to say about it.
			if (caller.kind === "stranger" && route.op.role !== "anyone") throw new ApiError("unauthorized", "sign in, or give a service key");
			const changes = request.method !== "GET";
			// A browser sends its cookie along by itself, so a change must also come from the console's own page.
			if (changes && caller.kind !== "key" && !ownOrigin(request)) {
				throw new ApiError("wrong_origin", "open the console at the address the relay was started with, or on its own machine");
			}
			if (caller.kind === "stranger") {
				if (failures.blockedFor(address, now) > 0) throw new ApiError("rate_limited", "too many failed sign-ins from this address; wait a minute");
				if (route.id === "session.github" && !starts.take(address, now)) throw new ApiError("rate_limited", "too many sign-ins are being started; wait a minute");
			}
			const account = caller.kind === "key" ? caller.id : caller.kind === "person" ? caller.member.id : undefined;
			if (account !== undefined && !Object.hasOwn(SIGNING_OUT, route.id) && !accounts.take(account, now)) throw new ApiError("rate_limited", "too many requests; wait a minute");
			const input = await inputOf(request, url, route);
			const browser: Browser = { origin: changes ? (origin ?? undefined) : undefined, userAgent: request.headers.get("user-agent") ?? undefined, visit: cookie(request, flowCookie) };
			let answer: Answer<OperationId>;
			try {
				answer = await dispatch(env, caller, route.id, input, browser);
			} catch (error) {
				if (route.id === "session.open" && error instanceof ApiError) {
					failures.fail(address, now);
					hub.refusedSignIn("stranger", "session.open", "a console link", { address });
				}
				throw error;
			}
			const secure = tls || isPublic(request);
			if (answer.cookie !== undefined) setCookie(headers, sessionCookie, answer.cookie, SESSION_MS / 1000, secure);
			if (answer.flow !== undefined) setCookie(headers, flowCookie, answer.flow, FLOW_COOKIE_SECONDS, secure);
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

	/** The pages a browser passes through on its way to GitHub and back. */
	const visit = async (request: Request, url: URL, address: string): Promise<Response> => {
		const headers = new Headers(always);
		headers.set("cache-control", "no-store");
		const state = url.searchParams.get("state");
		const flow = cookie(request, flowCookie);
		const now = hub.store.now();
		// Somebody on the way back with what they left with is not turned away for what strangers do.
		const returning = github.expects(state, flow);
		if (!returning && !admit(request, address)) return new Response("too many requests; wait a minute\n", { status: 429, headers });
		const go = (finished: Finished): Response => {
			const secure = tls || isPublic(request);
			if (finished.session !== undefined) setCookie(headers, sessionCookie, finished.session, SESSION_MS / 1000, secure);
			// What happened is told to this browser when its page asks, never written into the address.
			if (finished.outcome !== undefined && flow !== undefined) github.keep(flow, finished.outcome, finished.login);
			headers.set("location", finished.location);
			return new Response(undefined, { status: 303, headers });
		};
		try {
			if (url.pathname === "/github/register") {
				const registration = github.registration(state, flow);
				if ("location" in registration) return go(registration);
				headers.set(
					"content-security-policy",
					`default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; base-uri 'none'; form-action ${github.server}; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'`,
				);
				headers.set("content-type", "text/html; charset=utf-8");
				return new Response(consolePage("Create your GitHub app", registrationCard(registration)), { headers });
			}
			if (url.pathname === "/github/installed") {
				const session = sessionIn(request);
				const role = session && memberById(db, session.member_id)?.role;
				const owner = session && role && env.passkeys.rights(session, role) === "owner";
				// What the address says about an installation is not believed, and nobody else is told anything.
				if (!owner) return go({ location: "/#/overview" });
				return go(await github.installed(flow));
			}
			if (flow !== undefined && !ends.take(address, now)) return new Response("too many requests; wait a minute\n", { status: 429, headers });
			const browser = { address, userAgent: request.headers.get("user-agent") ?? undefined };
			const finished =
				url.pathname === "/github/setup"
					? await github.registered(url.searchParams, flow, sessionIn(request), browser)
					: await github.callback(url.searchParams, flow, sessionIn(request), browser);
			return go(finished);
		} catch (error) {
			log(`GET ${url.pathname} failed: ${error instanceof Error ? error.message : String(error)}`);
			// Told only to a browser whose own visit this was.
			return go({ location: "/#/overview", outcome: returning ? "unreachable" : undefined });
		}
	};

	/**
	 * Lightweight server-sent events for signed-in console sessions. Emits only coarse topic names
	 * (`presence`, `deliveries`, `directory`, `machines`) with zero message text, names, or counts.
	 */
	const events = (request: Request, address: string): Response => {
		const headers = new Headers(always);
		headers.set("cache-control", "no-store");
		const session = sessionIn(request);
		if (!session) {
			if (!strangers.take(address, hub.store.now())) return new Response("too many requests; wait a minute\n", { status: 429, headers });
			return new Response("unauthorized\n", { status: 401, headers });
		}
		if (hub.stopped) return new Response("stopping\n", { status: 503, headers });
		headers.set("content-type", "text/event-stream; charset=utf-8");
		headers.set("x-accel-buffering", "no");
		const encoder = new TextEncoder();
		let cleanup: (() => void) | undefined;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				let closed = false;
				const pending = new Set<string>();
				let flushTimer: Timer | undefined;
				const push = (chunk: string) => {
					if (closed) return;
					try {
						controller.enqueue(encoder.encode(chunk));
					} catch {
						close();
					}
				};
				const flush = () => {
					flushTimer = undefined;
					if (pending.size === 0) return;
					const topics = [...pending].join(",");
					pending.clear();
					push(`data: ${topics}\n\n`);
				};
				const onEvent = (topic: string) => {
					pending.add(topic);
					flushTimer ??= setTimeout(flush, 150);
				};
				const keepalive = setInterval(() => {
					if (hub.stopped) close();
					else push(": keepalive\n\n");
				}, 25_000);
				const close = () => {
					if (closed) return;
					closed = true;
					clearInterval(keepalive);
					if (flushTimer) clearTimeout(flushTimer);
					hub.events.delete(onEvent);
					try {
						controller.close();
					} catch {}
				};
				cleanup = close;
				hub.events.add(onEvent);
				request.signal.addEventListener("abort", close, { once: true });
				push(": connected\n\n");
			},
			cancel() {
				cleanup?.();
			},
		});
		return new Response(stream, { headers });
	};

	return async (request, source) => {
		const url = new URL(request.url);
		// A browser at a loopback name is not at the https public address; keys name themselves.
		if (strayLoopback(request.headers.get("host")) && !request.headers.has("authorization")) {
			return new Response(`open the console at ${publicOrigin}\n`, { status: 421, headers: always });
		}
		if (url.pathname.startsWith(`${API_BASE}/`)) return api(request, url, source);
		if (request.method === "GET" && url.pathname === "/events") return events(request, source);
		if (request.method === "GET" && Object.hasOwn(GITHUB_PAGES, url.pathname)) return visit(request, url, source);
		if (!admit(request, source)) return new Response("too many requests; wait a minute\n", { status: 429, headers: always });
		const file = request.method === "GET" || request.method === "HEAD" ? files.get(url.pathname) : undefined;
		if (!file) return new Response("not found\n", { status: 404, headers: always });
		const cacheControl = file.immutable ? "public, max-age=31536000, immutable" : "no-cache";
		if (request.headers.get("if-none-match") === file.etag) {
			return new Response(null, { status: 304, headers: { ...always, etag: file.etag, "cache-control": cacheControl } });
		}
		const acceptsGzip = file.gzip !== undefined && /\bgzip\b/i.test(request.headers.get("accept-encoding") ?? "");
		const body = request.method === "HEAD" ? null : acceptsGzip ? file.gzip : file.raw;
		return new Response(body, {
			headers: {
				...always,
				"content-type": file.type,
				"cache-control": cacheControl,
				etag: file.etag,
				vary: "Accept-Encoding",
				...(acceptsGzip ? { "content-encoding": "gzip" } : {}),
			},
		});
	};
}
