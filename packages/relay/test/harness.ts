import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallMode } from "@omp-mesh/api";
import {
	type ClientFrame,
	type ClientFrameOf,
	generateKey,
	type KeyPair,
	newNonce,
	parseCode,
	parseRelayFrame,
	PROTO,
	type RelayFrame,
	type RelayFrameOf,
	type SendEnvelope,
	signStatement,
} from "@omp-mesh/protocol";
import type { AdminCommand, AdminReply } from "../src/admin";
import { ADMIN_SOCKET, type Relay, startRelay } from "../src/server";

const WAIT_MS = 3000;

export class Client {
	readonly frames: RelayFrame[] = [];
	readonly closed: Promise<number>;
	#ws: WebSocket;
	#wake: (() => void)[] = [];
	#open: Promise<void>;

	constructor(url: string) {
		this.#ws = new WebSocket(`${url}/v1/connect`);
		const open = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<number>();
		this.#open = open.promise;
		this.closed = closed.promise;
		this.#ws.onopen = () => open.resolve();
		this.#ws.onmessage = event => {
			this.frames.push(parseRelayFrame(String(event.data)));
			this.#notify();
		};
		this.#ws.onclose = event => {
			closed.resolve(event.code);
			this.#notify();
		};
	}

	#notify(): void {
		for (const wake of this.#wake.splice(0)) wake();
	}

	async ready(): Promise<this> {
		await this.#open;
		return this;
	}

	raw(data: string): void {
		this.#ws.send(data);
	}

	write(frame: ClientFrame): void {
		this.#ws.send(JSON.stringify(frame));
	}

	/** Removes and returns the first frame of this type, waiting for it. */
	async next<T extends RelayFrame["t"]>(type: T, match: (frame: RelayFrameOf<T>) => boolean = () => true): Promise<RelayFrameOf<T>> {
		const deadline = Date.now() + WAIT_MS;
		for (;;) {
			const index = this.frames.findIndex(frame => frame.t === type && match(frame as RelayFrameOf<T>));
			if (index >= 0) return this.frames.splice(index, 1)[0] as RelayFrameOf<T>;
			if (this.#ws.readyState === WebSocket.CLOSED) throw new Error(`closed while waiting for ${type}; had ${JSON.stringify(this.frames)}`);
			const woken = Promise.withResolvers<void>();
			this.#wake.push(woken.resolve);
			const timer = setTimeout(woken.resolve, Math.max(0, deadline - Date.now()));
			await woken.promise;
			clearTimeout(timer);
			if (Date.now() >= deadline) throw new Error(`no ${type} frame; had ${JSON.stringify(this.frames)}`);
		}
	}

	/** Everything the relay sent before answering this has arrived once it returns. */
	async sync(): Promise<this> {
		const id = crypto.randomUUID();
		this.write({ t: "query", ids: [id] });
		await this.next("receipt", frame => frame.id === id);
		return this;
	}

	/** The frames of one type that have arrived, removed. */
	async drain<T extends RelayFrame["t"]>(type: T): Promise<RelayFrameOf<T>[]> {
		await this.sync();
		const found: RelayFrameOf<T>[] = [];
		for (let i = 0; i < this.frames.length; ) {
			if (this.frames[i].t === type) found.push(this.frames.splice(i, 1)[0] as RelayFrameOf<T>);
			else i++;
		}
		return found;
	}

	async close(): Promise<void> {
		this.#ws.close(1000);
		await this.closed;
	}
}

export interface Device {
	member: string;
	id: string;
	name: string;
	key: KeyPair;
}

export interface Draft {
	to: string;
	project: string;
	body?: string;
	id?: string;
	kind?: SendEnvelope["kind"];
	reply_to?: string;
	hops?: number;
	sent_at?: number;
}

/** A connected conversation. */
export class Peer extends Client {
	welcome!: RelayFrameOf<"welcome">;
	device!: Device;
	relayKey = "";
	now: () => number = Date.now;
	agentKey = "";
	instance = "";

	get address(): string {
		return this.welcome.address;
	}

	envelope(draft: Draft): SendEnvelope {
		const e = {
			id: draft.id ?? Bun.randomUUIDv7(),
			kind: draft.kind ?? ("message" as const),
			from: this.address,
			to: draft.to,
			project: draft.project,
			body: draft.body ?? "hello",
			reply_to: draft.reply_to,
			hops: draft.hops ?? 0,
			sent_at: draft.sent_at ?? this.now(),
		};
		const sig = signStatement(this.device.key, ["message", this.relayKey, e.id, e.kind, e.from, e.to, e.project, e.body, e.reply_to ?? "", e.hops, e.sent_at]);
		return { ...e, sig };
	}

	/** Sends and returns the relay's answer. */
	async say(draft: Draft): Promise<{ id: string; state?: string; error?: string }> {
		const envelope = this.envelope(draft);
		return this.post(envelope);
	}

	async post(envelope: SendEnvelope): Promise<{ id: string; state?: string; error?: string }> {
		this.write({ t: "send", envelope });
		await this.sync();
		const index = this.frames.findIndex(f => (f.t === "accepted" || f.t === "error") && f.id === envelope.id);
		const frame = this.frames.splice(index, 1)[0];
		if (frame?.t === "accepted") return { id: envelope.id, state: frame.state };
		if (frame?.t === "error") return { id: envelope.id, error: frame.code };
		throw new Error(`no answer to the send; had ${JSON.stringify(this.frames)}`);
	}

	/** Takes the offer of `id` and returns the grant. */
	async accept(id: string, run = true): Promise<RelayFrameOf<"grant">> {
		const offer = await this.next("offer", f => f.delivery === id);
		this.write({ t: "take", delivery: id, attempt: offer.attempt, run });
		return this.next("grant", f => f.delivery === id);
	}

	ack(delivery: string, attempt: number, state: ClientFrameOf<"ack">["state"], reason?: ClientFrameOf<"ack">["reason"]): Promise<this> {
		this.write({ t: "ack", delivery, attempt, state, reason });
		return this.sync();
	}

	/** What the relay says now; receipts pushed earlier are dropped. */
	async stateOf(id: string): Promise<string> {
		await this.receipts(id);
		this.write({ t: "query", ids: [id] });
		return (await this.next("receipt", f => f.id === id)).state;
	}

	/** The states of every receipt for `id` that has arrived. */
	async receipts(id: string): Promise<string[]> {
		await this.sync();
		const found: string[] = [];
		for (let i = 0; i < this.frames.length; ) {
			const frame = this.frames[i];
			if (frame.t === "receipt" && frame.id === id) {
				found.push(frame.state);
				this.frames.splice(i, 1);
			} else i++;
		}
		return found;
	}
}

export interface Join {
	inbox?: boolean;
	projects?: string[];
	mail?: ClientFrameOf<"hello">["mail"];
	mail_projects?: string[];
	agentKey?: string;
	instance?: string;
	opened?: boolean;
}

export class Mesh {
	readonly dir = mkdtempSync(join(tmpdir(), "mesh-"));
	/** The relay's injected clock; tests move it, nothing sleeps. */
	time = 1_800_000_000_000;
	relay!: Relay;
	#clients: Client[] = [];
	/** Where the relay takes GitHub to be. Nothing listens there unless a test says where an invented one does. */
	githubUrl = "http://127.0.0.1:9";
	/** Where the relay checks for newer releases; absent disables checks in tests unless overridden. */
	updateUrl?: string;
	noUpdateCheck?: boolean;
	updateVersion?: string;
	updateRevision?: string;
	installMode?: InstallMode;
	/** The relay's `--public-url`; https makes owners and admins need a passkey. */
	publicUrl?: string;
	/** Owners and admins need a passkey on this loopback relay too. */
	requirePasskeys?: boolean;
	/** What the relay logged, across restarts. */
	readonly logged: string[] = [];

	/** The session cookie's name over plain HTTP; with https it starts `__Host-`. */
	get sessionCookie(): string {
		return `mesh_session_${this.relay.relayKey.slice(0, 8)}`;
	}

	static async start(githubUrl?: string): Promise<Mesh> {
		const mesh = new Mesh();
		if (githubUrl !== undefined) mesh.githubUrl = githubUrl;
		await mesh.boot();
		return mesh;
	}

	/** web-app: alice and bob; api: bob and carol; secret (hidden): carol. */
	static async team(githubUrl?: string): Promise<Mesh> {
		const mesh = await Mesh.start(githubUrl);
		await mesh.admin({ cmd: "project-add", name: "web-app", remotes: ["https://github.com/acme/web-app"], hidden: false });
		await mesh.admin({ cmd: "project-add", name: "api", remotes: ["git@github.com:acme/api.git"], hidden: false });
		await mesh.admin({ cmd: "project-add", name: "secret", remotes: ["https://github.com/acme/secret"], hidden: true });
		await mesh.admin({ cmd: "member-add", name: "alice", projects: ["web-app"] });
		await mesh.admin({ cmd: "member-add", name: "bob", projects: ["web-app", "api"] });
		await mesh.admin({ cmd: "member-add", name: "carol", projects: ["api", "secret"] });
		return mesh;
	}

	async boot(): Promise<void> {
		this.relay = await startRelay({
			dir: this.dir,
			host: "127.0.0.1",
			port: 0,
			now: () => this.time,
			timeZone: "UTC",
			githubUrl: this.githubUrl,
			noUpdateCheck: this.noUpdateCheck ?? this.updateUrl === undefined,
			updateUrl: this.updateUrl,
			updateVersion: this.updateVersion,
			updateRevision: this.updateRevision,
			installMode: this.installMode,
			publicUrl: this.publicUrl,
			requirePasskeys: this.requirePasskeys,
			log: line => this.logged.push(line),
		});
	}

	async restart(): Promise<void> {
		await this.relay.stop();
		await this.boot();
	}

	async stop(): Promise<void> {
		for (const client of this.#clients) void client.close();
		await this.relay.stop();
		rmSync(this.dir, { recursive: true, force: true });
	}

	advance(ms: number): void {
		this.time += ms;
		this.relay.tick();
	}

	async request(command: AdminCommand): Promise<AdminReply> {
		const response = await fetch("http://relay/admin", { unix: join(this.dir, ADMIN_SOCKET), method: "POST", body: JSON.stringify(command) });
		return (await response.json()) as AdminReply;
	}

	async admin(command: AdminCommand): Promise<Extract<AdminReply, { ok: true }>> {
		const reply = await this.request(command);
		if (!reply.ok) throw new Error(reply.error);
		return reply;
	}

	async code(member: string) {
		const reply = await this.admin({ cmd: "invite", member });
		const code = parseCode(reply.code ?? "");
		if (!code) throw new Error("no code");
		return code;
	}

	async connect(): Promise<Client> {
		const client = await new Client(this.relay.url).ready();
		this.#clients.push(client);
		return client;
	}

	/** `hi` and the relay's `challenge`. */
	async challenge(code?: string): Promise<{ client: Client; nonce: string; challenge: RelayFrameOf<"challenge"> }> {
		const client = await this.connect();
		const nonce = newNonce();
		client.write({ t: "hi", proto: PROTO, nonce, code });
		return { client, nonce, challenge: await client.next("challenge") };
	}

	async enroll(code: { id: string; secret: string }, key: KeyPair, name: string, vouch?: string): Promise<Client> {
		const { client, nonce, challenge } = await this.challenge(code.id);
		const sig = signStatement(key, ["enroll", this.relay.relayKey, nonce, challenge.nonce, code.id, code.secret, key.publicKey, name]);
		client.write({ t: "enroll", code: code.id, secret: code.secret, key: key.publicKey, name, vouch, sig });
		return client;
	}

	/**
	 * A machine of a member's, joined with the operator's code. A second one is taken as already vouched for by their
	 * others, which is what a test of anything else wants; `vouched: false` leaves it as the relay does.
	 */
	async device(member: string, name = "laptop", { vouched = true } = {}): Promise<Device> {
		const code = await this.code(member);
		const key = generateKey();
		const client = await this.enroll(code, key, name);
		const enrolled = await client.next("enrolled");
		await client.closed;
		if (vouched) {
			const db = new Database(join(this.dir, "relay.db"));
			db.run("UPDATE devices SET vouched = 1 WHERE id = ?", [enrolled.device]);
			db.close();
		}
		return { member, id: enrolled.device, name: enrolled.name, key };
	}

	async open(device: Device, options: Join = {}): Promise<Peer> {
		const peer = await new Peer(this.relay.url).ready();
		this.#clients.push(peer);
		const nonce = newNonce();
		peer.write({ t: "hi", proto: PROTO, nonce });
		const challenge = await peer.next("challenge");
		peer.device = device;
		peer.relayKey = this.relay.relayKey;
		peer.now = () => this.time;
		peer.agentKey = options.agentKey ?? newNonce();
		peer.instance = options.instance ?? crypto.randomUUID();
		const projects = options.projects ?? ["web-app", "api"];
		const opened = options.opened ?? false;
		const sig = signStatement(device.key, ["hello", this.relay.relayKey, nonce, challenge.nonce, device.id, peer.instance, peer.agentKey, projects, opened]);
		peer.write({ t: "hello", device: device.id, instance: peer.instance, agent_key: peer.agentKey, projects, opened, sig, mail: options.mail, mail_projects: options.mail_projects, inbox: options.inbox });
		peer.welcome = await peer.next("welcome");
		return peer;
	}

	/** The same conversation again. */
	reopen(peer: Peer, options: Join = {}): Promise<Peer> {
		return this.open(peer.device, { agentKey: peer.agentKey, instance: peer.instance, ...options });
	}
}
