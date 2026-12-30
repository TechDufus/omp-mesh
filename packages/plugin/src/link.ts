/** The one socket to a relay. Nothing here is awaited by an omp event handler. */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import {
	BadFrame,
	type ClientFrame,
	type ClientFrameOf,
	CLOSE,
	type EnrollCode,
	exportKey,
	generateKey,
	importKey,
	LEASE_MS,
	MINUTE,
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
import { UPDATE } from "./version";

const HANDSHAKE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
/** A relay that restarts is back within seconds; one that stays away this long is worth a word. */
const LOST_MS = MINUTE;

type Challenge = RelayFrameOf<"challenge">;
type Refusal = RelayFrameOf<"error">;

/** What the relay says before it closes a connection, and why it does. */
const REFUSALS: Partial<Record<Refusal["code"], true>> = { unauthorized: true, removed: true, code_reused: true, suspended: true, unavailable: true };

/** `suspended`: the relay keeps the person out for now, and omp goes on trying. */
export type LinkState = "connecting" | "up" | "down" | "untrusted" | "suspended" | "revoked" | "version" | "replaced";

/** A failure a person can do something about, worded as its cause and the next step. */
class LinkError extends Error {
	constructor(
		message: string,
		readonly state: "down" | "untrusted" | "version" = "down",
	) {
		super(message);
	}
}

const hostOf = (url: string): string => new URL(url).host;

/** The relay is there and lets nobody in, or not this person before it has heard from GitHub. */
const unavailable = (host: string): string => `the relay at ${host} answers, but cannot let you in at the moment. If that lasts, ask whoever runs it`;

const NEW_CODE = "Get a new code (/mesh connect on a machine that is still joined, or from whoever runs the relay) and paste it with /mesh connect <code>";

/** `proto`: the version the relay speaks, when it said. */
function wrongVersion(host: string, proto?: number): LinkError {
	const which =
		proto === undefined || proto === PROTO
			? "speak different versions. Update the older of the two"
			: proto > PROTO
				? `speak different versions (${proto} and ${PROTO}): the plugin on this machine is too old. Update it: ${UPDATE}`
				: `speak different versions (${proto} and ${PROTO}): the relay is too old. Have whoever runs it update it`;
	return new LinkError(`the relay at ${host} and this plugin ${which}`, "version");
}

/** Why the socket could not be opened. Bun says more in the error event than a browser would. */
function unreachable(host: string, event: Event): LinkError {
	const error: unknown = "error" in event ? event.error : undefined;
	const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
	const message = "message" in event ? String(event.message) : "";
	if (/CERT|SELF_SIGNED|LEAF_SIGNATURE/.test(code) || /certificate/i.test(message)) {
		const clock = code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID" ? " Check this machine's clock too." : "";
		return new LinkError(
			`the certificate of the relay at ${host} is not trusted${code ? ` (${code})` : ""}. Give the relay one from a public authority, or start omp with NODE_EXTRA_CA_CERTS set to the file of the authority that signed it.${clock}`,
			"untrusted",
		);
	}
	return new LinkError(`the relay at ${host} is not reachable. Check that it runs and that this machine can reach it (network, VPN, firewall), then try again`);
}

/** Why a machine that had joined is not let in any more. */
function removed(code: Refusal["code"] | undefined): string {
	if (code === "code_reused")
		return `this machine was removed from the relay: the code it joined with was used a second time, on another machine. If that was not you, tell whoever runs the relay. ${NEW_CODE}`;
	if (code === "removed") return `this machine was removed from the relay (by /mesh leave, or by whoever runs it). ${NEW_CODE}`;
	return `the relay does not know this machine; it may have been restored from an older backup. ${NEW_CODE}`;
}

/** Why the relay did not let this machine join. */
function notJoined(refusal: Refusal | undefined, host: string): LinkError {
	switch (refusal?.code) {
		case "unsupported":
			return wrongVersion(host, refusal.proto);
		case "code_reused":
			return new LinkError(`that code had already been used on another machine. As a precaution the relay removed that machine, and this one did not join. ${NEW_CODE}, on each of the two`);
		case "removed":
			return new LinkError(`this machine was removed from the relay. ${NEW_CODE}`);
		case "rate_limited":
			return new LinkError(`the relay is refusing codes from this address after too many wrong ones. Wait ${Math.ceil((refusal.retry_after_ms ?? MINUTE) / MINUTE)} min, then paste the code again`);
		case "suspended":
			return new LinkError(`you are suspended on the relay at ${host}, so no machine of yours can join it. Ask whoever runs it, and join once that is lifted`);
		case "unavailable":
			return new LinkError(unavailable(host));
		case "forbidden":
			return new LinkError("you already have as many machines on this relay as it allows for one person. Remove one (/mesh leave there, or ask whoever runs the relay), then get a new code");
		default:
			return new LinkError(`the relay does not take this code: it was used before, is older than ten minutes, or was not copied whole. ${NEW_CODE}`);
	}
}

/** Opens a socket and has the relay prove its key; nothing about this machine is said before that. */
function dial(url: string, relayKey: string, code?: string): Promise<{ socket: WebSocket; clientNonce: string; challenge: Challenge }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ socket: WebSocket; clientNonce: string; challenge: Challenge }>();
	const host = hostOf(url);
	const clientNonce = newNonce();
	const socket = new WebSocket(`${url}/v1/connect`);
	const fail = (why: LinkError) => {
		clearTimeout(timer);
		reject(why);
		socket.close();
	};
	const stranger = () => new LinkError(`what answers at ${host} is not an omp-mesh relay. Check the address with whoever runs the relay`);
	const timer = setTimeout(() => fail(new LinkError(`the relay at ${host} did not answer. Check that it runs and that this machine can reach it, then try again`)), HANDSHAKE_MS);
	socket.onopen = () => socket.send(JSON.stringify({ t: "hi", proto: PROTO, nonce: clientNonce, code } satisfies ClientFrame));
	socket.onerror = event => fail(unreachable(host, event));
	socket.onclose = event => fail(event.code === CLOSE.version ? wrongVersion(host) : new LinkError(`the relay at ${host} closed the connection. Try again; if it keeps doing that, ask whoever runs it`));
	socket.onmessage = event => {
		try {
			const challenge = parseRelayFrame(String(event.data));
			if (challenge.t === "error") return fail(challenge.code === "unsupported" ? wrongVersion(host, challenge.proto) : notJoined(challenge, host));
			if (challenge.t !== "challenge") return fail(stranger());
			const statement = ["challenge", relayKey, clientNonce, challenge.nonce, challenge.owners, challenge.member ?? ""] as const;
			if (challenge.relay_key !== relayKey || !verifyStatement(relayKey, [...statement], challenge.sig)) {
				return fail(
					new LinkError(
						code === undefined
							? `the relay at ${host} could not prove that it is the one this machine joined: its key changed, or something else answers there. Ask whoever runs it; if the key did change, get a new code and paste it with /mesh connect <code>`
							: `the relay at ${host} could not prove that it is the one the code is for: the code was changed on the way, or the relay has another key now. Get a new code`,
					),
				);
			}
			clearTimeout(timer);
			socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
			resolve({ socket, clientNonce, challenge });
		} catch {
			fail(stranger());
		}
	};
	return promise;
}

/** The frames a relay sends before it closes a short connection. */
function exchange(socket: WebSocket, frame: ClientFrame): Promise<RelayFrame[]> {
	const { promise, resolve, reject } = Promise.withResolvers<RelayFrame[]>();
	const frames: RelayFrame[] = [];
	const timer = setTimeout(() => {
		reject(new LinkError("the relay did not answer. Try again"));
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

export interface Joined {
	store: RelayStore;
	/** The person's other machines on the relay. */
	others: number;
}

/**
 * Joins the relay a code names, under `deviceName` or a free name close to it. `agree` is asked with the repository owners
 * and with whose machine this becomes before the code's secret is sent; undefined when the person said no. The relay
 * names nobody for a code that was used: going on then only finishes an answer that got lost, or reports the reuse.
 */
export async function join(root: string, code: EnrollCode, deviceName: string, agree: (owners: string[], member: string | undefined) => Promise<boolean>): Promise<Joined | undefined> {
	const first = await dial(code.url, code.relayKey, code.id);
	const { owners, member } = first.challenge;
	first.socket.close();
	if (!(await agree(owners, member))) return undefined;
	// A new connection: the person may have thought longer than the relay waits.
	const { socket, clientNonce, challenge } = await dial(code.url, code.relayKey, code.id);
	// Kept until the relay has answered: a second try with another key would look like somebody else using the code.
	const pending = `${root}/joining-${code.id}.key`;
	const key = existsSync(pending) ? importKey(readFileSync(pending, "utf8")) : generateKey();
	mkdirSync(root, { recursive: true, mode: 0o700 });
	writePrivate(pending, exportKey(key));
	const name = toName(deviceName) ?? "device";
	const sig = signStatement(key, ["enroll", code.relayKey, clientNonce, challenge.nonce, code.id, code.secret, key.publicKey, name]);
	const vouch = code.vouch && vouchMac(code.vouch.secret, code.relayKey, key.publicKey);
	const frames = await exchange(socket, { t: "enroll", code: code.id, secret: code.secret, key: key.publicKey, name, vouch, sig });
	const enrolled = frames.find(frame => frame.t === "enrolled");
	if (!enrolled) {
		if (frames.length === 0) throw new LinkError("the connection was lost before the relay answered. Paste the same code again");
		const refusal = frames.find(frame => frame.t === "error");
		// Turned away unread: the same key goes with the next try.
		if (refusal?.code !== "rate_limited") rmSync(pending, { force: true });
		throw notJoined(refusal, hostOf(code.url));
	}
	rmSync(pending, { force: true });
	if (member !== undefined && enrolled.member !== member) throw new LinkError(`the relay at ${hostOf(code.url)} asked about joining as ${member} and then answered as ${enrolled.member}. Nothing was saved; tell whoever runs it`);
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
	return { store, others: enrolled.others };
}

/** Asks for the current list of projects without saying anything about a conversation. */
export async function refreshCatalog(store: RelayStore): Promise<void> {
	const { url, key, device } = store.settings;
	const { socket, clientNonce, challenge } = await dial(url, key);
	const sig = signStatement(store.deviceKey, ["catalog-get", key, clientNonce, challenge.nonce, device]);
	const catalog = (await exchange(socket, { t: "catalog_get", device, sig })).find(frame => frame.t === "catalog");
	if (catalog) store.setCatalog(catalog.payload, catalog.sig);
}

/**
 * Tells the relay that this membership ends, so that its key stops working there. False when the relay had no such device
 * any more. `url`: where the relay answers now.
 */
export async function leaveRelay(store: RelayStore, url = store.settings.url): Promise<boolean> {
	const { key, device } = store.settings;
	const { socket, clientNonce, challenge } = await dial(url, key);
	const sig = signStatement(store.deviceKey, ["leave", key, clientNonce, challenge.nonce, device]);
	const frames = await exchange(socket, { t: "leave", device, sig });
	if (frames.some(frame => frame.t === "left")) return true;
	if (frames.some(frame => frame.t === "error" && (frame.code === "removed" || frame.code === "code_reused" || frame.code === "unauthorized"))) return false;
	throw new LinkError("the relay did not confirm it");
}

export interface LinkEvents {
	/** What this conversation is, asked anew for each connection. */
	hello(): { agentKey: string; projects: string[]; opened: boolean; mail?: ClientFrameOf<"hello">["mail"]; mail_projects?: string[] };
	frame(frame: RelayFrame): void;
	state(state: LinkState): void;
	/** The relay has been out of reach for {@link LOST_MS}; `text` says so to the person. Once for each time it is lost. */
	lost(text: string): void;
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
	#problem: string | undefined;
	/** What the relay last said against this connection, which its closing then stands for. */
	#refusal: Refusal | undefined;
	/** The address this connection was welcomed as. */
	#address: string | undefined;
	#timer: Timer | undefined;
	/** Runs while the state is "down", which it stays through every new try. */
	#away: Timer | undefined;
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

	/** Why there is no connection and what to do about it, when that is known. */
	get problem(): string | undefined {
		return this.#state === "up" ? undefined : this.#problem;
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
		else if (slept && (this.#state === "down" || this.#state === "untrusted" || this.#state === "suspended") && !this.#dialing) this.#retry(0, this.#state);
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
		clearTimeout(this.#away);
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
			const { agentKey, projects, opened, mail, mail_projects } = this.#events.hello();
			const sig = signStatement(this.#store.deviceKey, ["hello", key, clientNonce, challenge.nonce, device, this.#instance, agentKey, projects, opened]);
			this.#socket = socket;
			this.#heard = Date.now();
			this.#refusal = this.#address = undefined;
			socket.onmessage = event => this.#receive(String(event.data));
			socket.onclose = event => {
				if (this.#socket === socket) this.#closed(event.code);
			};
			socket.send(JSON.stringify({ t: "hello", device, instance: this.#instance, agent_key: agentKey, projects, opened, sig, mail, mail_projects, inbox: true } satisfies ClientFrame));
			this.#dialing = false;
		} catch (error) {
			this.#dialing = false;
			if (this.#stopped) return;
			const known = error instanceof LinkError ? error : undefined;
			this.#problem = known?.message;
			if (known?.state === "version") this.#set("version");
			else this.#retry(undefined, known?.state);
		}
	}

	#receive(data: string): void {
		this.#heard = Date.now();
		let frame: RelayFrame;
		try {
			frame = parseRelayFrame(data);
		} catch (error) {
			// Dropped, but not in silence: what it said is missing from here on.
			if (error instanceof BadFrame) return this.#events.failed(new Error(`the relay sent something this version cannot read (${error.message})`));
			throw error;
		}
		try {
			if (frame.t === "error" && frame.id === undefined && (REFUSALS[frame.code] || frame.proto !== undefined)) {
				this.#refusal = frame;
				return;
			}
			if (frame.t === "welcome") {
				// The relay says `welcome` again when projects change, never with another name for the same connection.
				if (this.#address !== undefined && frame.address !== this.#address) return this.#events.failed(new Error("the relay tried to rename this conversation"));
				this.#address = frame.address;
				this.#attempt = 0;
				this.#problem = undefined;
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
		const host = hostOf(this.#store.settings.url);
		if (code === CLOSE.revoked || code === CLOSE.unauthorized) {
			this.#problem = removed(this.#refusal?.code);
			this.#set("revoked");
		} else if (code === CLOSE.version) {
			this.#problem = wrongVersion(host, this.#refusal?.proto).message;
			this.#set("version");
		} else if (code === CLOSE.replaced) this.#set("replaced");
		else if (code === CLOSE.suspended) {
			this.#problem = `you are suspended on the relay at ${host}. Ask whoever runs it; omp connects by itself once that is lifted`;
			this.#retry(undefined, "suspended");
		} else {
			this.#problem = this.#refusal?.code === "unavailable" ? unavailable(host) : undefined;
			this.#retry();
		}
	}

	#lost(delay?: number): void {
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket) socket.onmessage = socket.onclose = null;
		socket?.close();
		this.#problem = undefined;
		this.#retry(delay);
	}

	/** Any moment up to the limit, so that a restarted relay is not met by everyone at once. */
	#retry(delay = Math.random() * Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.#attempt), state: "down" | "untrusted" | "suspended" = "down"): void {
		this.#attempt = Math.min(this.#attempt + 1, 10);
		this.#set(state);
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.#connect(), delay);
		this.#timer.unref();
	}

	#set(state: LinkState): void {
		if (this.#state === state) return;
		this.#state = state;
		clearTimeout(this.#away);
		if (state === "down") {
			const text = `omp-mesh: the relay at ${hostOf(this.#store.settings.url)} has been out of reach for a minute. omp keeps trying; until it is back, nothing is sent from here or arrives.`;
			this.#away = setTimeout(() => this.#events.lost(text), LOST_MS);
			this.#away.unref();
		}
		this.#events.state(state);
	}
}
