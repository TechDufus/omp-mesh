/** The one socket to a relay. Nothing here is awaited by an omp event handler. */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import {
	BadFrame,
	type ClientFrame,
	CLOSE,
	type EnrollCode,
	exportKey,
	generateKey,
	importKey,
	LEASE_MS,
	newNonce,
	PROTO,
	parseRelayFrame,
	type RelayFrame,
	type RelayFrameOf,
	signStatement,
	toName,
	verifyStatement,
	vouchMac,
} from "@omp-mesh/protocol";
import { RelayStore, writePrivate } from "./config";

const HANDSHAKE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;

type Challenge = RelayFrameOf<"challenge">;

/** The relay speaks no version this plugin does; trying again changes nothing. */
class WrongVersion extends Error {}

/** Opens a socket and has the relay prove its key; nothing about this machine is said before that. */
function dial(url: string, relayKey: string, code?: string): Promise<{ socket: WebSocket; clientNonce: string; challenge: Challenge }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ socket: WebSocket; clientNonce: string; challenge: Challenge }>();
	const clientNonce = newNonce();
	const socket = new WebSocket(`${url}/v1/connect`);
	const fail = (why: string | Error) => {
		clearTimeout(timer);
		reject(typeof why === "string" ? new Error(why) : why);
		socket.close();
	};
	const timer = setTimeout(() => fail("the relay did not answer"), HANDSHAKE_MS);
	socket.onopen = () => socket.send(JSON.stringify({ t: "hi", proto: PROTO, nonce: clientNonce, code } satisfies ClientFrame));
	socket.onerror = () => fail("the relay is not reachable");
	socket.onclose = event => fail(event.code === CLOSE.version ? new WrongVersion("the relay needs another version of omp-mesh") : "the relay closed the connection");
	socket.onmessage = event => {
		try {
			const challenge = parseRelayFrame(String(event.data));
			if (challenge.t !== "challenge") return fail("the relay answered with something else");
			const statement = ["challenge", relayKey, clientNonce, challenge.nonce, challenge.owners] as const;
			if (challenge.relay_key !== relayKey || !verifyStatement(relayKey, [...statement], challenge.sig)) return fail("the relay could not prove that it is the one this machine joined");
			clearTimeout(timer);
			socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
			resolve({ socket, clientNonce, challenge });
		} catch {
			fail("the relay answered with something else");
		}
	};
	return promise;
}

/** The frames a relay sends before it closes a short connection. */
function exchange(socket: WebSocket, frame: ClientFrame): Promise<RelayFrame[]> {
	const { promise, resolve, reject } = Promise.withResolvers<RelayFrame[]>();
	const frames: RelayFrame[] = [];
	const timer = setTimeout(() => {
		reject(new Error("the relay did not answer"));
		socket.close();
	}, HANDSHAKE_MS);
	socket.onmessage = event => {
		try {
			frames.push(parseRelayFrame(String(event.data)));
		} catch {
			socket.close();
		}
	};
	socket.onclose = () => {
		clearTimeout(timer);
		resolve(frames);
	};
	socket.send(JSON.stringify(frame));
	return promise;
}

/** Joins the relay a code names. `agree` is asked with the repository owners before the code's secret is sent. */
export async function join(root: string, code: EnrollCode, hostname: string, agree: (owners: string[]) => Promise<boolean>): Promise<RelayStore | undefined> {
	const first = await dial(code.url, code.relayKey, code.id);
	const owners = first.challenge.owners;
	first.socket.close();
	if (!(await agree(owners))) return undefined;
	// A new connection: the person may have thought longer than the relay waits.
	const { socket, clientNonce, challenge } = await dial(code.url, code.relayKey, code.id);
	// Kept until the relay has answered: a second try with another key would look like somebody else using the code.
	const pending = `${root}/joining-${code.id}.key`;
	const key = existsSync(pending) ? importKey(readFileSync(pending, "utf8")) : generateKey();
	mkdirSync(root, { recursive: true, mode: 0o700 });
	writePrivate(pending, exportKey(key));
	const name = toName(hostname) ?? "device";
	const sig = signStatement(key, ["enroll", code.relayKey, clientNonce, challenge.nonce, code.id, code.secret, key.publicKey, name]);
	const vouch = code.vouch && vouchMac(code.vouch.secret, code.relayKey, key.publicKey);
	const frames = await exchange(socket, { t: "enroll", code: code.id, secret: code.secret, key: key.publicKey, name, vouch, sig });
	const enrolled = frames.find(frame => frame.t === "enrolled");
	if (!enrolled) {
		if (frames.length === 0) throw new Error("the connection was lost. Paste the same code again");
		rmSync(pending, { force: true });
		throw new Error("the relay refused the code. It works once and for ten minutes; get a new one");
	}
	rmSync(pending, { force: true });
	const store = RelayStore.create(
		root,
		{
			key: code.relayKey,
			url: code.url,
			member: enrolled.member,
			device: enrolled.device,
			deviceName: enrolled.name,
			owners,
			checkouts: {},
			trusted: code.vouch ? [key.publicKey, code.vouch.by] : [key.publicKey],
			minted: {},
		},
		key,
	);
	const catalog = frames.find(frame => frame.t === "catalog");
	if (catalog) store.setCatalog(catalog.payload, catalog.sig);
	return store;
}

/** Asks for the current list of projects without saying anything about a conversation. */
export async function refreshCatalog(store: RelayStore): Promise<void> {
	const { url, key, device } = store.settings;
	const { socket, clientNonce, challenge } = await dial(url, key);
	const sig = signStatement(store.deviceKey, ["catalog-get", key, clientNonce, challenge.nonce, device]);
	const catalog = (await exchange(socket, { t: "catalog_get", device, sig })).find(frame => frame.t === "catalog");
	if (catalog) store.setCatalog(catalog.payload, catalog.sig);
}

export type LinkState = "connecting" | "up" | "down" | "revoked" | "version" | "replaced";

export interface LinkEvents {
	/** What this conversation is, asked anew for each connection. */
	hello(): { agentKey: string; projects: string[]; opened: boolean };
	frame(frame: RelayFrame): void;
	state(state: LinkState): void;
	/** Handling a frame failed. An error in a socket callback would end omp, so it stops here. */
	failed(error: unknown): void;
}

export class Link {
	readonly #store: RelayStore;
	readonly #events: LinkEvents;
	/** Names this omp to the relay, so that two that resumed one conversation are told apart. */
	readonly #instance = crypto.randomUUID();
	#socket: WebSocket | undefined;
	#state: LinkState = "connecting";
	#timer: Timer | undefined;
	#dialing = false;
	#attempt = 0;
	#heard = 0;
	#ticked = 0;
	#stopped = false;

	constructor(store: RelayStore, events: LinkEvents) {
		this.#store = store;
		this.#events = events;
	}

	get state(): LinkState {
		return this.#state;
	}

	start(): void {
		void this.#connect();
	}

	/** False when there is no connection to carry it. */
	send(frame: ClientFrame): boolean {
		if (this.#state !== "up" || !this.#socket) return false;
		this.#socket.send(JSON.stringify(frame));
		return true;
	}

	/** Called on every heartbeat: a laptop that slept, or a network that went silent, shows here first. */
	check(): void {
		const now = Date.now();
		const slept = this.#ticked > 0 && now - this.#ticked > LEASE_MS;
		this.#ticked = now;
		if (this.#state === "up" && (slept || now - this.#heard > LEASE_MS)) this.#lost();
		else if (slept && this.#state === "down" && !this.#dialing) this.#retry(0);
	}

	/** A person typed here: this omp takes the conversation back from another one that has it open. */
	reclaim(): void {
		if (this.#state === "replaced") this.#retry(0);
	}

	stop(farewell: "bye" | "retire"): void {
		if (this.#stopped) return;
		this.send({ t: farewell });
		this.#stopped = true;
		clearTimeout(this.#timer);
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket) socket.onmessage = socket.onclose = null;
		socket?.close();
	}

	async #connect(): Promise<void> {
		if (this.#dialing || this.#socket || this.#stopped) return;
		this.#dialing = true;
		const { url, key, device } = this.#store.settings;
		try {
			const { socket, clientNonce, challenge } = await dial(url, key);
			if (this.#stopped) return socket.close();
			const { agentKey, projects, opened } = this.#events.hello();
			const sig = signStatement(this.#store.deviceKey, ["hello", key, clientNonce, challenge.nonce, device, this.#instance, agentKey, projects, opened]);
			this.#socket = socket;
			this.#heard = Date.now();
			socket.onmessage = event => this.#receive(String(event.data));
			socket.onclose = event => {
				if (this.#socket === socket) this.#closed(event.code);
			};
			socket.send(JSON.stringify({ t: "hello", device, instance: this.#instance, agent_key: agentKey, projects, opened, sig } satisfies ClientFrame));
			this.#dialing = false;
		} catch (error) {
			this.#dialing = false;
			if (this.#stopped) return;
			if (error instanceof WrongVersion) this.#set("version");
			else this.#retry();
		}
	}

	#receive(data: string): void {
		this.#heard = Date.now();
		let frame: RelayFrame;
		try {
			frame = parseRelayFrame(data);
		} catch (error) {
			// A newer relay may say more than this version knows; anything else malformed is dropped just the same.
			if (error instanceof BadFrame) return;
			throw error;
		}
		try {
			if (frame.t === "welcome") {
				this.#attempt = 0;
				this.#set("up");
			}
			if (frame.t === "drain") return this.#lost(frame.retry_after_ms);
			this.#events.frame(frame);
		} catch (error) {
			this.#events.failed(error);
		}
	}

	#closed(code: number): void {
		this.#socket = undefined;
		if (this.#stopped) return;
		if (code === CLOSE.revoked || code === CLOSE.unauthorized) this.#set("revoked");
		else if (code === CLOSE.version) this.#set("version");
		else if (code === CLOSE.replaced) this.#set("replaced");
		else this.#retry();
	}

	#lost(delay?: number): void {
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket) socket.onmessage = socket.onclose = null;
		socket?.close();
		this.#retry(delay);
	}

	/** Any moment up to the limit, so that a restarted relay is not met by everyone at once. */
	#retry(delay = Math.random() * Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.#attempt)): void {
		this.#attempt = Math.min(this.#attempt + 1, 10);
		this.#set("down");
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.#connect(), delay);
		this.#timer.unref();
	}

	#set(state: LinkState): void {
		if (this.#state === state) return;
		this.#state = state;
		this.#events.state(state);
	}
}
