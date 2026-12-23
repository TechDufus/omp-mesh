import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BadFrame, CLOSE, type ErrorCode, exportKey, generateKey, importKey, isUuid, type KeyPair, MAX_BODY_BYTES, MAX_FRAME_BYTES, parseClientFrame } from "@omp-mesh/protocol";
import type { Server, ServerWebSocket } from "bun";
import { parseAdminCommand, runAdmin } from "./admin";
import { handle } from "./handlers";
import { handshake } from "./handshake";
import { type Conn, Hub, type SocketData } from "./hub";
import { SourceLimiter } from "./limiter";
import { KEY_FILE } from "./store/backup";
import { prepareDir, Store } from "./store/db";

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

export function isLoopback(host: string): boolean {
	return host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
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
	const alive = await fetch("http://relay/ping", { unix: path }).then(
		() => true,
		() => false,
	);
	if (alive) throw new Error(`a relay is already serving ${path}; stop it first`);
	unlinkSync(path);
}

export async function startRelay(options: RelayOptions): Promise<Relay> {
	const { host, tls, behindProxy } = options;
	if (!tls && !behindProxy && !isLoopback(host)) throw new Error(`refusing to listen on ${host} without TLS; give --tls-cert and --tls-key, or --behind-proxy when a proxy ends TLS`);
	const dir = resolve(options.dir);
	const log = options.log ?? (() => {});
	prepareDir(dir);
	const socketPath = join(dir, ADMIN_SOCKET);
	await claimSocket(socketPath);
	const store = Store.open(dir, options.now ?? Date.now);
	let hub: Hub;
	try {
		hub = new Hub(dir, store, relayKey(dir), log);
		hub.start();
	} catch (error) {
		store.close();
		throw error;
	}
	const limiter = new SourceLimiter();

	const receive = (conn: Conn, data: string) => {
		try {
			const frame = parseClientFrame(data);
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
	// asked of it before this function first yields, by which time `defaultUrl` is set.
	let defaultUrl: string | undefined;
	const admin = Bun.serve({
		unix: socketPath,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/admin") return new Response("ok\n");
			const command = parseAdminCommand(await request.json().catch(() => undefined));
			if (!command || hub.stopped) return Response.json({ ok: false, error: "the relay does not understand this command; use the same version for both" });
			return Response.json(runAdmin(hub, command, defaultUrl));
		},
	});

	let server: Server<SocketData>;
	try {
		chmodSync(socketPath, 0o600);
		server = Bun.serve<SocketData>({
			hostname: host.replace(/^\[|\]$/g, ""),
			port: options.port,
			tls,
			fetch(request, server) {
				const { pathname } = new URL(request.url);
				if (pathname === "/healthz") return new Response("ok\n");
				if (pathname !== "/v1/connect") return new Response("not found\n", { status: 404 });
				// The proxy appends the address it saw, so only the last entry is its own word.
				const forwarded = behindProxy ? request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
				const source = forwarded || server.requestIP(request)?.address || "unknown";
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
				},
				message(ws: ServerWebSocket<SocketData>, data) {
					const conn = ws.data.conn;
					if (!conn || conn.closed) return;
					if (typeof data === "string") receive(conn, data);
					else hub.close(conn, CLOSE.bad);
				},
				close(ws: ServerWebSocket<SocketData>, code) {
					if (code === CLOSE.oversize) {
						const from = ws.data.conn?.conversation?.address ?? ws.data.source;
						hub.quiet.say("frame too large", `${from} sent a frame over ${MAX_FRAME_BYTES} bytes and was cut off`, store.now());
					}
					if (ws.data.conn) hub.socketClosed(ws.data.conn);
				},
			},
		});
	} catch (error) {
		await admin.stop(true);
		if (existsSync(socketPath)) unlinkSync(socketPath);
		store.close();
		throw error;
	}

	const address = `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${server.port}`;
	const url = `${tls ? "wss" : "ws"}://${address}`;
	if (isLoopback(host) && !behindProxy) defaultUrl = url;

	const tick = () => hub.tick();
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
