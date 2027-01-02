import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { InstallMode } from "@omp-mesh/api";
import { BadFrame, CLOSE, type ErrorCode, exportKey, generateKey, importKey, isUuid, type KeyPair, MAX_BODY_BYTES, MAX_FRAME_BYTES, parseClientFrame } from "@omp-mesh/protocol";
import type { Server, ServerWebSocket } from "bun";
import { type AdminEnv, parseAdminCommand, runAdmin } from "./admin";
import { createWeb, isLoopback, MAX_REQUEST_BYTES } from "./api/http";
import { GithubSignIn } from "./github/service";
import { Passkeys, relyingParty } from "./passkey/policy";
import { handle } from "./handlers";
import { handshake } from "./handshake";
import { type Conn, Hub, type SocketData } from "./hub";
import { SourceLimiter } from "./limiter";
import { KEY_FILE } from "./store/backup";
import { prepareDir, Store } from "./store/db";
import { UpdateChecker } from "./updates";

export const ADMIN_SOCKET = "admin.sock";
const HI_MS = 5000;
const TICK_MS = 500;
const IDLE_TIMEOUT_S = 60;
const BACKPRESSURE_BYTES = 1024 * 1024;
const FLUSH_MS = 2000;
/** A Unix socket path longer than this cannot be bound. */
const MAX_SOCKET_PATH = 100;

export interface RelayOptions {
	/** The data directory: database, key, revocations and the admin socket. */
	dir: string;
	host: string;
	port: number;
	/** PEM text. */
	tls?: { cert: string; key: string };
	/** A reverse proxy ends TLS in front of the relay and names the client in `X-Forwarded-For`. */
	behindProxy?: boolean;
	/** `https://…` as browsers and machines reach the relay: whom the console accepts, and the address in join codes. */
	publicUrl?: string;
	/** The IANA zone that names days, taken when the database has none yet. */
	timeZone?: string;
	/** The GitHub server people sign in with: `https://github.com`, or a GitHub Enterprise Server. */
	githubUrl?: string;
	/** Turn off outbound checks for newer omp-mesh releases. */
	noUpdateCheck?: boolean;
	/** Override the GitHub Releases API URL (for tests or a mirror). */
	updateUrl?: string;
	/** Override build metadata (for tests). */
	updateVersion?: string;
	updateRevision?: string;
	installMode?: InstallMode;
	/**
	 * Owners and admins need a passkey on a plain loopback relay too, which needs none. It only adds: nothing turns the
	 * requirement off elsewhere. For trying it in a browser, which makes passkeys for `localhost` without a certificate.
	 */
	requirePasskeys?: boolean;
	now?: () => number;
	log?: (line: string) => void;
}

export interface Relay {
	/** `ws://host:port` or `wss://…`; clients connect to `/v1/connect` under it. */
	url: string;
	relayKey: string;
	stop(): Promise<void>;
	/** One round of timeouts, expiry, grace periods and presence. Runs by itself too. */
	tick(): void;
}

/** The origin of an address this relay talks to or is reached at; plain `http://` only where nobody else can listen. */
function originOf(what: string, text: string): string {
	const url = URL.parse(text);
	const secure = url?.protocol === "https:" || (url?.protocol === "http:" && isLoopback(url.hostname));
	if (!url || !secure || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
		throw new Error(`${what} must be https://host[:port] (http:// only on loopback), not ${text}`);
	}
	return url.origin;
}

/** An HTTPS URL (or loopback HTTP URL) with a path, for a release endpoint or test fixture. */
function originAndPathOf(what: string, text: string): string {
	const url = URL.parse(text);
	const secure = url?.protocol === "https:" || (url?.protocol === "http:" && isLoopback(url.hostname));
	if (!url || !secure || url.username || url.password || url.hash) {
		throw new Error(`${what} must be https://host[:port]/path (http:// only on loopback), not ${text}`);
	}
	return url.href;
}

/** Connections that have not said who they are: what one address may hold at once, and all of them together. */
const WAITING_PER_SOURCE = 512;
const WAITING_IN_ALL = 4096;

/**
 * With `--behind-proxy` and an https public address everything comes through the proxy, which must pass the public
 * `Host` and say in `X-Forwarded-For` whom it saw. A request that does not is refused: taken for one of this machine's
 * own, it would be given a cookie without `Secure`.
 */
function proxyProblem(headers: Headers, publicHost: string): string | undefined {
	const host = headers.get("host") ?? "";
	// As a proxy may name the default port.
	if (URL.parse(`https://${host}`)?.host !== publicHost) return `the proxy sent Host ${JSON.stringify(host.slice(0, 80))}, not ${publicHost}; it must pass the public Host on`;
	return headers.has("x-forwarded-for") ? undefined : "the proxy sent no X-Forwarded-For; it must add the address it saw";
}

function relayKey(dir: string): KeyPair {
	const path = join(dir, KEY_FILE);
	if (!existsSync(path)) writeFileSync(path, exportKey(generateKey()), { mode: 0o600, flag: "wx" });
	chmodSync(path, 0o600);
	return importKey(readFileSync(path, "utf8"));
}

/** Refuses to share a data directory with a running relay, and clears the socket a killed one left. */
export async function claimSocket(path: string): Promise<void> {
	if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error(`${path} is too long for a Unix socket; choose a shorter --dir`);
	if (!existsSync(path)) return;
	const alive = await fetch("http://relay/ping", { unix: path, signal: AbortSignal.timeout(5_000) }).then(
		() => true,
		() => false,
	);
	if (alive) throw new Error(`a relay is already serving ${path}; stop it first`);
	unlinkSync(path);
}

export async function startRelay(options: RelayOptions): Promise<Relay> {
	const { host, tls, behindProxy } = options;
	if (!tls && !behindProxy && !isLoopback(host)) throw new Error(`refusing to listen on ${host} without TLS; give --tls-cert and --tls-key, or --behind-proxy when a proxy ends TLS`);
	const publicUrl = options.publicUrl === undefined ? undefined : originOf("the public address", options.publicUrl);
	const githubUrl = originOf("the GitHub address", options.githubUrl ?? "https://github.com");
	const updateUrl = options.updateUrl === undefined ? undefined : originAndPathOf("the update address", options.updateUrl);
	const publicSecure = publicUrl?.startsWith("https://") ?? false;
	const proxyHost = behindProxy && publicUrl && publicSecure ? new URL(publicUrl).host : undefined;
	const bare = host.replace(/^\[|\]$/g, "");
	// Only a relay nobody but its own machine can reach goes without passkeys and answers to its loopback names.
	const plain = !tls && !behindProxy && isLoopback(bare) && !publicSecure;
	const dir = resolve(options.dir);
	const log = options.log ?? (() => {});
	prepareDir(dir);
	const socketPath = join(dir, ADMIN_SOCKET);
	await claimSocket(socketPath);
	const store = Store.open(dir, options.now ?? Date.now);
	let hub: Hub;
	try {
		hub = new Hub(dir, store, relayKey(dir), log, githubUrl);
		hub.start(options.timeZone);
	} catch (error) {
		store.close();
		throw error;
	}
	const limiter = new SourceLimiter();

	// A machine that has said who it is, is never turned away for how many others have not.
	const waiting = new Map<string, number>();
	const counted = new WeakSet<Conn>();
	let waitingInAll = 0;
	const release = (conn: Conn) => {
		if (!counted.delete(conn)) return;
		waitingInAll--;
		const left = (waiting.get(conn.source) ?? 1) - 1;
		if (left > 0) waiting.set(conn.source, left);
		else waiting.delete(conn.source);
	};

	const receive = (conn: Conn, data: string) => {
		try {
			const frame = parseClientFrame(data);
			if (hub.stopped) {
				if (conn.conversation) hub.send(conn, { t: "error", code: "unavailable", ...badSend(data) });
				return;
			}
			if (conn.stage === "live" && conn.conversation) handle(hub, conn, conn.conversation, frame);
			else handshake(hub, limiter, conn, frame);
		} catch (error) {
			const from = conn.conversation?.address ?? conn.source;
			if (error instanceof BadFrame) {
				// The reason names a field or a rule, never what was in it.
				hub.quiet.say("bad frame", `a bad frame from ${from}: ${error.message}`, store.now());
				// After `hello` the sender is known: the frame is answered and ignored, and everything else goes on.
				if (conn.conversation) return hub.send(conn, { t: "error", code: "bad_frame", ...badSend(data) });
				hub.send(conn, { t: "error", code: "bad_frame" });
				return hub.close(conn, CLOSE.bad);
			}
			log(`a frame from ${from} failed: ${error instanceof Error ? error.message : String(error)}`);
			hub.send(conn, { t: "error", code: "unavailable" });
			hub.close(conn, CLOSE.failed);
		}
	};

	// Bound before the public port, so that whoever finds the port open finds the operator's socket too. Nothing is
	// asked of either before this function first yields, by which time `env` and `web` are set.
	let env: AdminEnv;
	let web: (request: Request, source: string) => Promise<Response>;
	const admin = Bun.serve({
		unix: socketPath,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/admin") return new Response("ok\n");
			const command = parseAdminCommand(await request.json().catch(() => undefined));
			if (!command || hub.stopped) return Response.json({ ok: false, error: "the relay does not understand this command; use the same version for both" });
			return Response.json(await runAdmin(env, command));
		},
	});

	let server: Server<SocketData>;
	try {
		chmodSync(socketPath, 0o600);
		server = Bun.serve<SocketData>({
			hostname: host.replace(/^\[|\]$/g, ""),
			port: options.port,
			tls,
			maxRequestBodySize: MAX_REQUEST_BYTES,
			fetch(request, server) {
				const { pathname } = new URL(request.url);
				if (pathname === "/healthz") return hub.stopped ? new Response("stopping\n", { status: 503 }) : new Response("ok\n");
				if (proxyHost !== undefined) {
					const problem = proxyProblem(request.headers, proxyHost);
					if (problem !== undefined) {
						hub.refusedProxy(problem);
						return new Response(`${problem}\n`, { status: 421 });
					}
				}
				// The proxy appends the address it saw, so only the last entry is its own word.
				const forwarded = behindProxy ? request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
				const source = forwarded || server.requestIP(request)?.address || "unknown";
				if (pathname !== "/v1/connect") {
					if (pathname === "/events") server.timeout(request, 0);
					return web(request, source);
				}
				if (waitingInAll >= WAITING_IN_ALL || (waiting.get(source) ?? 0) >= WAITING_PER_SOURCE) return new Response("too many connections; try again\n", { status: 429 });
				if (server.upgrade(request, { data: { source } })) return undefined;
				return new Response("a WebSocket upgrade is required\n", { status: 426 });
			},
			websocket: {
				idleTimeout: IDLE_TIMEOUT_S,
				maxPayloadLength: MAX_FRAME_BYTES,
				backpressureLimit: BACKPRESSURE_BYTES,
				open(ws: ServerWebSocket<SocketData>) {
					const conn: Conn = { ws, source: ws.data.source, stage: "new", closed: false, clientNonce: "", relayNonce: "" };
					conn.timer = setTimeout(() => hub.close(conn, CLOSE.bad), HI_MS);
					ws.data.conn = conn;
					hub.conns.add(conn);
					counted.add(conn);
					waitingInAll++;
					waiting.set(conn.source, (waiting.get(conn.source) ?? 0) + 1);
				},
				message(ws: ServerWebSocket<SocketData>, data) {
					const conn = ws.data.conn;
					if (!conn || conn.closed) return;
					if (typeof data === "string") receive(conn, data);
					else hub.close(conn, CLOSE.bad);
					if (conn.stage === "live") release(conn);
				},
				close(ws: ServerWebSocket<SocketData>, code) {
					if (code === CLOSE.oversize) {
						const from = ws.data.conn?.conversation?.address ?? ws.data.source;
						hub.quiet.say("frame too large", `${from} sent a frame over ${MAX_FRAME_BYTES} bytes and was cut off`, store.now());
					}
					if (ws.data.conn) {
						release(ws.data.conn);
						hub.socketClosed(ws.data.conn);
					}
				},
			},
		});
	} catch (error) {
		await admin.stop(true);
		if (existsSync(socketPath)) unlinkSync(socketPath);
		store.close();
		throw error;
	}

	const address = `${bare.includes(":") ? `[${bare}]` : bare}:${server.port}`;
	const url = `${tls ? "wss" : "ws"}://${address}`;
	// Without TLS the relay's own machine reaches it by loopback wherever it also listens there.
	const local = isLoopback(bare) ? address : bare === "0.0.0.0" || bare === "::" ? `${bare === "::" ? "[::1]" : "127.0.0.1"}:${server.port}` : undefined;
	// Where a browser may be when GitHub sends it back: the public address, and this machine's own names for loopback
	// only where nobody else reaches the relay.
	const scheme = tls ? "https" : "http";
	const loopback = plain ? [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`] : [];
	const origins = [...new Set([...(publicUrl ? [publicUrl] : []), ...loopback])];
	const rp = relyingParty(plain, publicUrl, server.port ?? 0);
	const passkeys = new Passkeys(!plain || options.requirePasskeys === true, rp);
	if (!rp) {
		log(`passkeys are required here for owners and admins, and there is no address they work at: ${publicUrl ? "the public address is a bare IP, and a passkey needs a name" : "`--public-url https://<name>` is missing"}. Until then owners act as owners only through \`console\`, admins not at all, and nobody signs in with GitHub from elsewhere`);
	} else {
		const elsewhere = store.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM passkeys WHERE rp_id <> ?").get(rp.id)?.n ?? 0;
		if (elsewhere > 0) log(`${elsewhere} passkeys were registered for another address than ${rp.id} and do not work here: owners get in with \`console\`, admins with a code from an owner`);
	}
	const github = new GithubSignIn({ hub, dir, origins, passkeys, log });
	const updates = new UpdateChecker({
		db: store.db,
		now: () => store.now(),
		log,
		disabled: options.noUpdateCheck,
		url: updateUrl,
		version: options.updateVersion,
		revision: options.updateRevision,
		install: options.installMode,
		onAvailable: version => hub.setRelayUpdate(version),
	});
	env = {
		hub,
		dir,
		publicUrl,
		codeUrl: publicUrl ? publicUrl.replace(/^http/, "ws") : isLoopback(bare) && !behindProxy ? url : undefined,
		startedAt: store.now(),
		// Where loopback names are refused, the link has to name the public address.
		consoleUrl: publicUrl && (publicSecure || tls) ? publicUrl : `${scheme}://${local ?? address}`,
		github,
		passkeys,
		updates,
	};
	web = createWeb({ env, tls: tls !== undefined, log });

	const tick = () => {
		hub.tick();
		github.tick();
		updates.tick();
	};
	const timer = setInterval(() => {
		try {
			tick();
		} catch (error) {
			log(`sweep failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}, TICK_MS);
	// Whoever waits for this line may give a command the moment it appears.
	await fetch("http://relay/ping", { unix: socketPath });
	log(`serving ${url}`);

	let stopping: Promise<void> | undefined;
	const stop = async () => {
		hub.stopped = true;
		clearInterval(timer);
		github.close();
		updates.close();
		for (const conn of hub.conns) {
			// Spread the reconnects out.
			if (conn.stage === "live") hub.send(conn, { t: "drain", retry_after_ms: 500 + Math.floor(Math.random() * 4500) });
		}
		server.stop();
		await admin.stop(true);
		const deadline = Date.now() + FLUSH_MS;
		while (Date.now() < deadline && [...hub.conns].some(conn => !conn.closed && conn.ws.getBufferedAmount() > 0)) await Bun.sleep(10);
		for (const conn of hub.conns) hub.close(conn, CLOSE.restart);
		await server.stop(true);
		if (existsSync(socketPath)) unlinkSync(socketPath);
		hub.meter.flush();
		hub.reports.close();
		store.close();
	};

	return { url, relayKey: hub.key.publicKey, tick, stop: () => (stopping ??= stop()) };
}

/** For a `send` that was refused as a frame: which message it was, and what was wrong with it when that has a name. */
function badSend(data: string): { id: string; code: ErrorCode } | undefined {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Reflect.get(value, "t") !== "send") return undefined;
	const envelope: unknown = Reflect.get(value, "envelope");
	if (typeof envelope !== "object" || envelope === null) return undefined;
	const id: unknown = Reflect.get(envelope, "id");
	if (typeof id !== "string" || !isUuid(id)) return undefined;
	const body: unknown = Reflect.get(envelope, "body");
	if (typeof body === "string" && Buffer.byteLength(body) > MAX_BODY_BYTES) return { id, code: "too_large" };
	const kind: unknown = Reflect.get(envelope, "kind");
	// A later kind of message.
	const unknownKind = typeof kind === "string" && kind !== "message" && kind !== "progress";
	return { id, code: unknownKind ? "unsupported" : "bad_frame" };
}
