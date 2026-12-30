/** What a conversation writes to teammates and is told about it, against a relay that does as the test says. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type AgentSessionHandle, isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ClientFrame, type Envelope, generateKey, HOUR, type KeyPair, type MailDevice, MINUTE, MOST_HOPS, newNonce, parseClientFrame, type RelayFrame, type SendEnvelope, signStatement, verifyStatement } from "@omp-mesh/protocol";
import { readReason } from "../src/hold";
import { RelayStore } from "../src/config";
import { processStart } from "../src/local";
import { Mesh } from "../src/mesh";
import { SealedMail } from "../src/sealed-mail";
import type { SessionRecord } from "../src/sessions";
import { MAX_CLAIMS } from "../src/work";
import { createWorld, type World } from "./git-fixture";
import { ompApi } from "./omp-api";

const SELF = "alice@laptop.1";
const PEER = "alice@desktop.1";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

let relay: KeyPair;
let peer: KeyPair;
let device: string;
let server: Bun.Server<undefined>;
let socket: Bun.ServerWebSocket<undefined>;
let heard: ClientFrame[];
/** Messages for this conversation the relay has, by delivery; those it was told are held stay. */
let stored: Map<string, Envelope>;
/** The conversation's session: what omp records of what it was given. */
let entries: unknown[];
let handed: { id: string; body: string }[];
/** What the plugin wrote into the conversation, which a resume reads back. */
let notes: object[];
/** While the connection is stalled, how many statuses the relay has yet to answer. */
let stalled: number | undefined;
let mesh: Mesh;
let cwd: string;
let sessionId: string;
let mainSessionId: string;
const model = { provider: "local", id: "chat" };
let count = 0;

/** Opens a conversation, or the same one again, as omp does when it starts and on a `/resume`; a copy names its `parentSession`. */
async function open(one: Mesh, id: string, where: () => string, parentSession?: string): Promise<void> {
	const sessionManager = { getSessionId: () => id, getEntries: () => entries, getHeader: () => ({ parentSession }), getCwd: where, getSessionFile: () => undefined, ensureOnDisk: async () => {} };
	const ui = { confirm: async () => true, notify: () => {}, setStatus: () => {}, setWidget: () => {}, select: async () => undefined };
	mainSessionId = id;
	one.bind(ompApi({ appendEntry: (_type: string, note: object) => notes.push(note) }), { sessionManager, hasUI: true, ui, model } as unknown as ExtensionContext);
	await one.ready;
}

const say = (frame: RelayFrame) => void socket.send(JSON.stringify(frame));
function welcome(vouched = true) {
	say({ t: "welcome", inbox: true, address: SELF, member: "alice", joined: ["web"], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched });
	if (vouched) say({ t: "inbox", count: 0, items: [], allowances: [], more_allowances: false, own: "automatic", others: "automatic" });
}
const sends = (): SendEnvelope[] => heard.flatMap(frame => (frame.t === "send" ? [frame.envelope] : []));

/** Polls, since what is awaited comes over a real socket, which no fake clock moves. */
async function until(done: () => boolean): Promise<void> {
	for (let turn = 0; !done(); turn++) {
		if (turn > 400) throw new Error("not reached");
		await Bun.sleep(5);
	}
}

beforeEach(async () => {
	[relay, peer, device, heard, stored, entries, handed, notes, stalled] = [generateKey(), generateKey(), Bun.randomUUIDv7(), [], new Map(), [], [], [], undefined];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			message(from, data) {
				socket = from;
				const frame = parseClientFrame(String(data));
				heard.push(frame);
				if (frame.t === "hi") {
					const nonce = newNonce();
					say({ t: "challenge", relay_key: relay.publicKey, nonce, owners: [], sig: signStatement(relay, ["challenge", relay.publicKey, frame.nonce, nonce, [], ""]) });
				} else if (frame.t === "hello") {
					welcome();
					say({ t: "devices", devices: [{ id: device, name: "desktop", key: peer.publicKey, certs: [] }] });
					say({ t: "presence", project: "web", peers: [{ member: "alice", conversations: [{ address: PEER, state: "idle" }] }] });
				} else if (frame.t === "status") {
					if (stalled === undefined) say({ t: "pong" });
					else stalled++;
				} else if (frame.t === "send") say({ t: "accepted", id: frame.envelope.id, state: "pending" });
				else if (frame.t === "take") say({ t: "grant", delivery: frame.delivery, attempt: frame.attempt, envelope: stored.get(frame.delivery) as Envelope, age_s: 0, may_run: frame.run });
				else if (frame.t === "take_held") {
					for (const [delivery, envelope] of stored) {
						if (heard.some(one => one.t === "ack" && one.state === "held" && one.delivery === delivery)) say({ t: "grant", delivery, attempt: 2, envelope, age_s: 0, may_run: false });
					}
				}
			},
		},
	});
	mesh = new Mesh(path.join(world.dir, `mesh-agent-${count}`));
	const key = generateKey();
	const store = RelayStore.create(
		mesh.root,
		{ key: relay.publicKey, url: `ws://127.0.0.1:${server.port}`, member: "alice", device: Bun.randomUUIDv7(), deviceName: "laptop", owners: ["github.com/acme"], checkouts: {}, trusted: [key.publicKey, peer.publicKey], minted: {} },
		key,
	);
	const payload = JSON.stringify({ version: 1, projects: [{ name: "web", remotes: ["github.com/acme/web"] }] });
	store.setCatalog(payload, signStatement(relay, ["catalog", relay.publicKey, payload]));

	const session = {
		sessionManager: { getSessionId: () => mainSessionId },
		settings: Settings.isolated(),
		subscribe: () => () => {},
		modelRegistry: { find: () => undefined, hasProvider: () => false, onCatalogLanded: () => () => {} },
		model,
		isStreaming: false,
		isRunActive: false,
		hasAdmittedSubmission: false,
		hasPendingWake: false,
		getPlanModeState: () => undefined,
		ircWakesPending: false,
		hasQueuedIrcFrom: () => false,
		deliverIrcMessage: async (message: { id: string; body: string }) => {
			handed.push(message);
			entries.push({ type: "custom_message", customType: "irc:incoming", details: { id: message.id } });
			return "woken";
		},
	} as unknown as AgentSessionHandle;
	AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", session, sessionFile: null, status: "running" });

	cwd = world.repo(`mesh-web-${count++}`, { origin: "https://github.com/acme/web" });
	sessionId = Bun.randomUUIDv7();
	await open(mesh, sessionId, () => cwd);
	await until(() => AgentRegistry.global().get(PEER) !== undefined);
});

afterEach(async () => {
	mesh.close("bye");
	AgentRegistry.global().unregister("Main");
	await server.stop(true);
});

/** A message of the desktop's arrives; resolves once omp has it, or the relay has it back. */
async function arrive(change: Partial<Envelope> = {}, released?: boolean): Promise<Envelope> {
	const base = { id: Bun.randomUUIDv7(), kind: "message" as const, from: PEER, to: SELF, project: "web", body: "shall I?", hops: 0, sent_at: Date.now(), ...change };
	const sig = signStatement(peer, ["message", relay.publicKey, base.id, base.kind, base.from, base.to, base.project, base.body, base.reply_to ?? "", base.hops, base.sent_at]);
	const envelope: Envelope = { ...base, sig, sender: { member: "alice", address: PEER, device, project: "web", on_project: true }, accepted_at: Date.now(), expires_at: Date.now() + MINUTE };
	stored.set(envelope.id, envelope);
	say({ t: "offer", delivery: envelope.id, attempt: 1, kind: envelope.kind, sender: envelope.sender, to: envelope.to, reply_to: envelope.reply_to, hops: envelope.hops, age_s: 0, released });
	await until(() => heard.some(frame => frame.t === "ack" && frame.delivery === envelope.id));
	return envelope;
}

/** The agent writes, as omp hands the message to the teammate's stand-in. */
async function write(body: string): Promise<SendEnvelope> {
	await AgentRegistry.global().get(PEER)?.session?.deliverIrcMessage({ id: Bun.randomUUIDv7(), from: "Main", to: PEER, body, ts: Date.now() });
	return sends().at(-1) as SendEnvelope;
}

/** Waits until the conversation has handled everything the relay said before this: it refuses another person's offer. */
async function heardOut(): Promise<void> {
	const marker = Bun.randomUUIDv7();
	say({ t: "offer", delivery: marker, attempt: 1, kind: "message", sender: { member: "bob", address: "bob@desktop.1", device, project: "web", on_project: true }, to: SELF, hops: 0, age_s: 0 });
	await until(() => heard.some(frame => frame.t === "ack" && frame.delivery === marker));
}

describe("what a write is marked as following", () => {
	test("the one message just read from there", async () => {
		const question = await arrive();
		expect((await write("yes")).reply_to).toBe(question.id);
		expect((await write("and another thing")).reply_to).toBeUndefined();
	});

	test("nothing when two were read, so that neither is taken for the one answered", async () => {
		await arrive();
		await arrive();
		expect((await write("yes")).reply_to).toBeUndefined();
		expect((await write("no")).reply_to).toBeUndefined();
	});

	test("nothing when the one read had waited", async () => {
		await arrive({ sent_at: Date.now() - 11 * MINUTE });
		expect((await write("go ahead and merge it")).reply_to).toBeUndefined();
	});

	test("nothing once the run it was read in is over", async () => {
		await arrive();
		mesh.runEnded(false);
		expect((await write("done")).reply_to).toBeUndefined();
	});
});

test("half a character is sent well-formed, and signed as it is sent", async () => {
	const sent = await write("ok \ud83e");
	expect(sent.body).toBe("ok \ufffd");
	const key = RelayStore.all(mesh.root, () => {})[0].deviceKey.publicKey;
	expect(verifyStatement(key, ["message", relay.publicKey, sent.id, sent.kind, sent.from, sent.to, sent.project, sent.body, "", sent.hops, sent.sent_at], sent.sig)).toBe(true);
});

describe("what the agent is told of a message that waits", () => {
	test("nothing once it has been read", async () => {
		const sent = await write("which port?");
		say({ t: "receipt", id: sent.id, state: "held", reason: "limit", why: "rate" });
		say({ t: "receipt", id: sent.id, state: "recorded" });
		await heardOut();
		expect(mesh.takeFacts()).toBeUndefined();
	});

	test("once, however often the relay says it again, and anew for another reason", async () => {
		const sent = await write("which port?");
		const told = async (...receipts: Pick<Extract<RelayFrame, { t: "receipt" }>, "reason" | "why">[]) => {
			for (const receipt of receipts) say({ t: "receipt", id: sent.id, state: "held", ...receipt });
			await heardOut();
			return mesh.takeFacts();
		};
		expect(await told({ reason: "limit", why: "rate" })).toContain("It goes in by itself");
		expect(await told({ reason: "limit", why: "rate" }, { reason: "limit", why: "rate" })).toBeUndefined();
		expect(await told({ reason: "waiting", why: "other" }, { reason: "waiting", why: "other" })).toContain("waits until alice types there");
		expect(await told({ reason: "waiting", why: "other" })).toBeUndefined();
	});

	test("which one it was, where several are under way", async () => {
		const first = await write("one");
		const second = await write("two");
		say({ t: "receipt", id: second.id, state: "held", reason: "limit", why: "replies" });
		await heardOut();
		expect(mesh.takeFacts()).toContain(`Your message to ${PEER} (the 2nd you wrote there) waits`);
		say({ t: "receipt", id: second.id, state: "recorded" });
		say({ t: "receipt", id: first.id, state: "held", reason: "limit", why: "rate" });
		await heardOut();
		expect(mesh.takeFacts()).toContain(`Your message to ${PEER} waits`);
	});

	test("not that an answer waits here once it has come in", async () => {
		const question = await write("which port?");
		await arrive({ reply_to: question.id, sent_at: Date.now() - 25 * HOUR });
		await mesh.typed();
		expect(mesh.takeFacts()).toBeUndefined();
	});
});

describe("a question answered without a mark", () => {
	const away = async () => {
		say({ t: "presence", project: "web", peers: [{ member: "alice", conversations: [] }] });
		await heardOut();
		return mesh.takeFacts();
	};
	const asked = async (body: string) => {
		const sent = await write(body);
		say({ t: "receipt", id: sent.id, state: "recorded" });
		await heardOut();
		return sent;
	};
	const waiting = () => AgentRegistry.global().get(PEER)?.session?.isStreaming;

	test("is closed, so that nothing more is said to be coming for it, on a resume either", async () => {
		const question = await asked("which port?");
		await arrive();
		expect(notes).toContainEqual({ answered: question.id });
		expect(await away()).toBeUndefined();
	});

	test("leaves a second one to be waited for until the run is over", async () => {
		const first = await asked("which port?");
		const second = await asked("and which host?");
		await arrive();
		expect(notes).toContainEqual({ answered: first.id });
		// What a `wait` for the second goes by: still to come.
		expect(waiting()).toBe(true);
		await arrive();
		expect(waiting()).toBe(false);
		expect(await away()).toBeUndefined();
	});

	test("takes the second one with it when the run ends after one reply to both", async () => {
		await asked("which port?");
		await asked("and which host?");
		await arrive();
		mesh.runEnded(false);
		expect(await away()).toBeUndefined();
	});
});

test("a relay pinned to a daemon directory is connected to there, however its path is written, and nowhere else", async () => {
	const before = process.env.OMP_DAEMON_DIR;
	RelayStore.all(mesh.root, () => {})[0].update({ daemonDir: "/run/work/" });
	try {
		for (const [dir, connects] of [["/run/work", true], ["/run/other", false]] as const) {
			process.env.OMP_DAEMON_DIR = dir;
			await open(mesh, Bun.randomUUIDv7(), () => cwd);
			expect(mesh.store !== undefined).toBe(connects);
		}
	} finally {
		if (before === undefined) delete process.env.OMP_DAEMON_DIR;
		else process.env.OMP_DAEMON_DIR = before;
	}
});

/** A first-contact binding from the authenticated directory. No local configuration or extra join. */
async function contact(member = "bob", name = "desk") {
	const signing = generateKey();
	const dir = path.join(mesh.root, `peer-${member}-${name}`);
	mkdirSync(dir, { mode: 0o700 });
	const mail = new SealedMail(dir, relay.publicKey);
	const id = Bun.randomUUIDv7();
	const key = signing.publicKey;
	const encryption_key = await mail.publicKey();
	const sig = signStatement(signing, ["mail-device", relay.publicKey, member, id, name, key, encryption_key]);
	const binding: MailDevice = { id, name, key, encryption_key, sig, certs: [] };
	const address = `${member}@${name}.1`;
	const presence = { member, conversations: [{ address, state: "idle" as const, mail: true }] };
	return { signing, mail, binding, address, presence };
}

async function sealedReply(bob: { mail: SealedMail; address: string; signing: KeyPair; binding: MailDevice }, reply: string, to: string) {
	const store = mesh.store!;
	const mail = heard.find(frame => frame.t === "hello")?.mail;
	if (!mail) throw new Error("no project key announced");
	const id = Bun.randomUUIDv7();
	const scope = { id, from: bob.address, to, project: "web" };
	const alice = { ...mail, id: store.settings.device, name: "laptop", key: store.deviceKey.publicKey, certs: [] };
	const body = await bob.mail.sealFor([alice], reply, scope);
	const sent_at = Date.now();
	const sig = signStatement(bob.signing, ["message", relay.publicKey, id, "message", bob.address, scope.to, scope.project, body, "", 1, sent_at]);
	const sender = { member: "bob", address: bob.address, device: bob.binding.id, project: "web", on_project: true };
	stored.set(id, { ...scope, kind: "message", sender, body, hops: 1, sig, sent_at, accepted_at: sent_at, expires_at: sent_at + MINUTE });
	return { id, body, offer: (attempt: number) => say({ t: "offer", delivery: id, attempt, kind: "message", sender, to, hops: 1, age_s: 0 }) };
}

test("a directory without inbox support is not permission to wake the agent", async () => {
	const bob = await contact();
	say({ t: "welcome", address: SELF, member: "alice", joined: ["web"], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched: true });
	say({ t: "mail_directory", project: "web", revision: 1, member: "bob", devices: [bob.binding] });
	say({ t: "presence", project: "web", peers: [bob.presence] });
	const { id, offer } = await sealedReply(bob, "Check the migration.", SELF);
	offer(1);
	await heardOut();
	expect(heard.find(frame => frame.t === "ack" && frame.delivery === id)).toMatchObject({ state: "refused", reason: "unsupported" });
	expect(heard.some(frame => frame.t === "take" && frame.delivery === id)).toBe(false);
	expect(handed).toEqual([]);
});

test("accepting queued own mail mid-turn does not wait for the running prompt submission", async () => {
	const id = Bun.randomUUIDv7();
	const sent_at = Date.now();
	const sig = signStatement(peer, ["message", relay.publicKey, id, "message", PEER, SELF, "web", "join this run", "", 0, sent_at]);
	const own: Envelope = { id, kind: "message", from: PEER, to: SELF, project: "web", body: "join this run", hops: 0, sent_at, sig, sender: { member: "alice", address: PEER, device, project: "web", on_project: true }, accepted_at: sent_at, expires_at: sent_at + MINUTE };
	stored.set(id, own);
	say({ t: "inbox", count: 1, items: [], allowances: [], more_allowances: false, own: "queue", others: "ask" });
	await heardOut();

	const session = AgentRegistry.global().get("Main")!.session!;
	Object.assign(session, { isStreaming: true, isRunActive: true, hasAdmittedSubmission: true, waitForAdmittedSubmissions: () => new Promise<void>(() => {}) });
	mesh.runStarted();

	const inboxPromise = mesh.inbox!.show({
		mode: "rpc",
		ui: {
			async select(_title: string, options: string[]) {
				return options.find(label => label.startsWith("1. ")) ?? "Accept once";
			},
			async confirm() { return true; },
			notify() {},
		},
	} as never);
	await until(() => heard.some(frame => frame.t === "inbox"));
	const list = heard.findLast(frame => frame.t === "inbox")!;
	say({ t: "inbox", request: list.request, count: 1, items: [{ delivery: id, from: PEER, project: "web", sent_at, expired: false }], allowances: [], more_allowances: false, own: "queue", others: "ask" });
	await until(() => heard.some(frame => frame.t === "preview"));
	const preview = heard.findLast(frame => frame.t === "preview")!;
	say({ t: "preview", request: preview.request, envelope: own });
	await until(() => heard.some(frame => frame.t === "decide"));
	const decide = heard.findLast(frame => frame.t === "decide")!;
	say({ t: "offer", delivery: id, attempt: 1, accepted: true, kind: "message", sender: own.sender, to: SELF, hops: 0, age_s: 0 });
	say({ t: "decision", request: decide.request, result: "ok" });
	await inboxPromise;

	await until(() => heard.some(frame => frame.t === "take" && frame.delivery === id));
	expect(heard.some(frame => frame.t === "ack" && frame.delivery === id && frame.state === "released")).toBe(false);
	Object.assign(session, { isStreaming: false, isRunActive: false, hasAdmittedSubmission: false });
	mesh.runEnded(false);
	await until(() => handed.some(message => message.id === id));
	expect(handed.map(message => message.id)).toEqual([id]);
});

test("switching others to automatic defers immediate peer offers until the inbox command exits", async () => {
	const bob = await contact();
	say({ t: "inbox", count: 1, items: [], allowances: [], more_allowances: false, own: "automatic", others: "ask" });
	say({ t: "mail_directory", project: "web", revision: 1, member: "bob", devices: [bob.binding] });
	say({ t: "presence", project: "web", peers: [bob.presence] });
	await until(() => mesh.writeRefusal(bob.address) === undefined);
	const { id, offer } = await sealedReply(bob, "Automatic now.", SELF);

	const exiting = Promise.withResolvers<void>();
	const session = AgentRegistry.global().get("Main")!.session!;
	Object.assign(session, { hasAdmittedSubmission: true, waitForAdmittedSubmissions: () => exiting.promise });

	const answers = ["Settings", "Other people's agents: Ask once", "Automatic"];
	const inboxPromise = mesh.inbox!.show({
		mode: "rpc",
		ui: {
			async select() { return answers.shift(); },
			async confirm() { return true; },
			notify() {},
		},
	} as never);
	await until(() => heard.some(frame => frame.t === "inbox"));
	const list = heard.findLast(frame => frame.t === "inbox")!;
	say({ t: "inbox", request: list.request, count: 1, items: [], allowances: [], more_allowances: false, own: "automatic", others: "ask" });
	await until(() => heard.some(frame => frame.t === "policy"));
	const policyReq = heard.findLast(frame => frame.t === "policy")!;
	say({ t: "inbox", count: 0, items: [], allowances: [], more_allowances: false, own: "automatic", others: "automatic" });
	say({ t: "decision", request: policyReq.request, result: "ok" });
	offer(1);
	await inboxPromise;
	await Bun.sleep(25);
	expect(heard.some(frame => frame.t === "ack" && frame.delivery === id && frame.state === "released")).toBe(false);

	Object.assign(session, { hasAdmittedSubmission: false });
	exiting.resolve();
	await until(() => handed.some(message => message.id === id));
	expect(handed.map(message => message.id)).toEqual([id]);
});

test("project mail waits for native ownership to end, while my own machines can still join", async () => {
	const bob = await contact();
	say({ t: "mail_directory", project: "web", revision: 1, member: "bob", devices: [bob.binding] });
	say({ t: "presence", project: "web", peers: [bob.presence] });
	await until(() => mesh.writeRefusal(bob.address) === undefined);
	const { id, offer } = await sealedReply(bob, "Check the migration.", SELF);
	let attempt = 0;
	const deferred = async () => {
		offer(++attempt);
		await until(() => heard.some(frame => (frame.t === "take" || frame.t === "ack") && frame.delivery === id && frame.attempt === attempt));
		expect(heard.findLast(frame => frame.t === "take" || frame.t === "ack")).toMatchObject({ t: "ack", delivery: id, attempt, state: "released" });
	};
	const session = AgentRegistry.global().get("Main")!.session!;
	Object.assign(session, { isRunActive: true, runStartedAt: Date.now() });
	mesh.runEnded(true);
	await mesh.changed();
	await deferred();
	expect(heard.findLast(frame => frame.t === "status")).toMatchObject({ state: "busy" });
	const own = await arrive();
	expect(handed.map(message => message.id)).toEqual([own.id]);
	Object.assign(session, { isRunActive: false, runStartedAt: undefined });
	mesh.runEnded(false);

	for (const flag of ["hasAdmittedSubmission", "hasPendingWake", "hasPendingDeferredExtensions", "isSessionTransitioning", "isBusyForSnapshot", "ircWakesPending"]) {
		Object.assign(session, { [flag]: true });
		await deferred();
		Object.assign(session, { [flag]: false });
	}
	Object.assign(session, { queuedMessageCount: 1 });
	await deferred();
	Object.assign(session, { queuedMessageCount: 0 });
	Object.assign(session, { getPlanModeState: () => ({ enabled: true }) });
	await deferred();
	Object.assign(session, { getPlanModeState: () => undefined });
	await mesh.input(false, deferred);
	offer(++attempt);
	await until(() => handed.some(message => message.id === id));
	expect(handed.map(message => message.id)).toEqual([own.id, id]);
});

test.each(["stalled fold", "steer"] as const)("a %s keeps only the disputed project wake out of this request, retries and resumed history", async race => {
	const bob = await contact();
	say({ t: "mail_directory", project: "web", revision: 1, member: "bob", devices: [bob.binding] });
	say({ t: "presence", project: "web", peers: [bob.presence] });
	await until(() => mesh.writeRefusal(bob.address) === undefined);

	const history: ContextEvent["messages"] = [];
	const record = (message: ContextEvent["messages"][number]) => {
		if (message.role !== "custom") throw new Error("expected a native IRC record");
		history.push(message);
		entries.push({ type: "custom_message", customType: message.customType, details: message.details });
	};
	const session = AgentRegistry.global().get("Main")!.session!;
	if (!isLocalAgentSession(session)) throw new Error("expected a local session");
	const host: Omit<IrcBridgeHost, "agent"> & { agent: Pick<IrcBridgeHost["agent"], "emitExternalEvent"> } = {
		sessionManager: session.sessionManager,
		isDisposed: () => false,
		isStreaming: () => session.isStreaming,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: records => bridge.queueIdleWake(records),
		agent: { emitExternalEvent: event => { if (event.type === "message_end") record(event.message); } },
	};
	const bridge = new IrcBridge(host as IrcBridgeHost);
	const idle = Promise.withResolvers<void>();
	Object.assign(session, {
		messages: history,
		deliverIrcMessage: bridge.deliver.bind(bridge),
		hasQueuedIrcFrom: bridge.hasQueuedFrom.bind(bridge),
		waitForIdle: () => idle.promise,
	});
	const wake = async (text: string) => {
		const mail = await sealedReply(bob, text, SELF);
		mail.offer(1);
		await until(() => bridge.hasQueuedFrom(bob.address));
		return mail.id;
	};
	const context = (messages: ContextEvent["messages"]) => mesh.context({ type: "context", messages }, sessionId)?.messages ?? messages;

	// Native wake: context first, then the input events. Keep this project history, including on resume.
	const prior = await wake("Earlier review");
	const [first] = bridge.drainIdleWakes();
	Object.assign(session, { isRunActive: true });
	mesh.runStarted();
	const [visible] = context([first]);
	if (visible?.role !== "custom") throw new Error("expected a standalone IRC turn");
	expect(visible.attribution).toBe("agent");
	expect(visible.content).toContain("Earlier review");
	expect(visible.content).not.toContain("?progress");
	record(first);
	await mesh.changed();
	await until(() => heard.some(frame => frame.t === "ack" && frame.delivery === prior && frame.state === "recorded"));
	Object.assign(session, { isRunActive: false });
	mesh.runEnded(false);

	const disputed = await wake("A second review");
	await session.deliverIrcMessage({ id: Bun.randomUUIDv7(), from: PEER, to: "Main", body: "Own agent", ts: Date.now() });
	const user = { role: "user" as const, content: "Keep my input", timestamp: Date.now() };
	if (race === "stalled fold") {
		jest.useFakeTimers();
		try {
			let admitted = false;
			const input = mesh.input(true, async () => { admitted = true; });
			expect(admitted).toBe(false);
			jest.advanceTimersByTime(3_001);
			await input;
			expect(admitted).toBe(true);
		} finally {
			jest.useRealTimers();
			idle.resolve();
		}
		// Unlike a wake, prompt setup first flushes the pending records to the live session.
		bridge.flushPending();
		await mesh.changed();
	}
	Object.assign(session, { isRunActive: true });
	mesh.runStarted();
	const uncommitted = bridge.drainIdleWakes();
	const request = context([...history, ...uncommitted, user]);
	for (const message of uncommitted) record(message);
	await mesh.changed();
	expect(history[1]).toMatchObject({ content: expect.stringContaining("A second review") });
	expect(history[2]).toMatchObject({ content: expect.stringContaining("Own agent") });
	expect(request).toEqual([visible, history[2], user]);
	await until(() => heard.some(frame => frame.t === "ack" && frame.delivery === disputed));
	expect(heard.filter(frame => frame.t === "ack" && frame.delivery === disputed)).toEqual([expect.objectContaining({ state: "held", reason: "waiting" })]);
	expect(context([...history, user])).toEqual(request);
	expect(context(history)).toEqual([visible, history[2]]);

	mesh.close("bye");
	entries.push(...notes.map(data => ({ type: "custom", customType: "omp-mesh", data })));
	mesh = new Mesh(path.dirname(mesh.root));
	await open(mesh, sessionId, () => cwd);
	expect(context([...history, user])).toEqual(request);
});

test("shares sealed text with verified people alongside own agents; a directory withdrawal stops only that member", async () => {
	const bob = await contact();
	const carol = await contact("carol");
	const store = mesh.store!;
	const hello = heard.find(frame => frame.t === "hello");
	if (!hello?.mail) throw new Error(`no project key announced: ${mesh.peerPolicyBlock()}`);
	expect(verifyStatement(store.deviceKey.publicKey, ["mail-device", relay.publicKey, "alice", store.settings.device, "laptop", store.deviceKey.publicKey, hello.mail.encryption_key], hello.mail.sig)).toBe(true);
	for (const person of [bob, carol]) say({ t: "mail_directory", project: "web", revision: 1, member: person.presence.member, devices: [person.binding] });
	say({ t: "presence", project: "web", peers: [
		{ member: "alice", conversations: [{ address: PEER, state: "idle" }] },
		{ ...bob.presence, github: { login: "builder", name: "Bob Smith" } },
		{ ...carol.presence, github: { login: "reviewer", name: "Carol" } },
	] });
	await until(() => AgentRegistry.global().get("carol@web") !== undefined);
	for (const to of [PEER, "bob@web", bob.address, carol.address]) expect(mesh.writeRefusal(to)).toBeUndefined();
	expect(mesh.writeRefusal("bob@another.1")).toContain("not sent");
	const target = AgentRegistry.global().get("bob@web")?.session;
	if (!target) throw new Error("the verified contact does not have a write address");
	const question = "The migration still needs a review.";
	await target.deliverIrcMessage({ id: Bun.randomUUIDv7(), from: "Main", to: "bob@web", body: question, ts: Date.now() });
	const outgoing = sends().at(-1)!;
	expect(outgoing.body).not.toContain(question);
	expect(await bob.mail.openFor(bob.binding.id, outgoing.body, outgoing)).toBe(question);
	expect(await carol.mail.openFor(carol.binding.id, outgoing.body, outgoing)).toBeUndefined();

	const reply = "I reviewed the migration.";
	const { id, body, offer } = await sealedReply(bob, reply, "alice@web");
	offer(1);
	await until(() => handed.some(message => message.id === id));
	const received = handed.find(message => message.id === id)?.body;
	expect(received).toContain(reply);
	expect(received).not.toContain(body);
	expect(received).toMatch(/bob@web[^\n]*\n> [^\n]*@builder[^\n]*Bob Smith/);
	expect(received).not.toMatch(/reviewer|Carol/);
	expect(received).toContain(`agent://${bob.address}`);
	expect(mesh.writeRefusal("builder@web")).toContain("not sent");

	say({ t: "mail_directory", project: "web", revision: 2, member: "bob", devices: [] });
	await until(() => AgentRegistry.global().get(bob.address) === undefined);
	expect(mesh.writeRefusal("bob@web")).toContain("not sent");
	expect(mesh.roster("person")?.joined[0].peers.find(peer => peer.member === "bob")?.conversations).toMatchObject([{ address: bob.address, mail: undefined }]);
	expect(mesh.roster()?.joined[0].peers.find(peer => peer.member === "bob")?.conversations).toEqual([]);
	expect(mesh.writeRefusal("carol@web")).toBeUndefined();
	await expect(target.deliverIrcMessage({ id: Bun.randomUUIDv7(), from: "Main", to: "bob@web", body: "not for a revoked device", ts: Date.now() })).rejects.toThrow("not sent");
	expect(sends()).toEqual([outgoing]);
	mesh.hold({ kind: "repository", what: "github.com/alice/not-shared" });
	expect(mesh.writeRefusal("carol@web")).toContain("not sent");
	expect(mesh.writeRefusal(PEER)).toBeUndefined();
});

test("the first exchange chooses one of two matching projects for this conversation and its copies", async () => {
	const projects = ["web", "docs"].map(name => ({ name, remotes: ["github.com/acme/web"] }));
	const payload = JSON.stringify({ version: 1, projects });
	mesh.store!.setCatalog(payload, signStatement(relay, ["catalog", relay.publicKey, payload]));
	sessionId = Bun.randomUUIDv7();
	await open(mesh, sessionId, () => cwd);
	await until(() => mesh.address === SELF);
	const bob = await contact();
	const carol = await contact("carol");
	const both = () => {
		say({ t: "welcome", inbox: true, address: SELF, member: "alice", joined: ["web", "docs"], visiting: [], open: [], epoch: Bun.randomUUIDv7(), vouched: true });
		for (const [project, person] of [["web", bob], ["docs", carol]] as const) {
			say({ t: "mail_directory", project, revision: 1, member: person.presence.member, devices: [person.binding] });
			say({ t: "presence", project, peers: [person.presence] });
		}
	};
	both();
	await until(() => mesh.roster()?.peerMail?.length === 2);
	const target = AgentRegistry.global().get(bob.address)?.session;
	if (!target) throw new Error("missing verified sender");
	await target.deliverIrcMessage({ id: Bun.randomUUIDv7(), from: "Main", to: bob.address, body: "web release notes", ts: Date.now() });
	expect(mesh.writeRefusal("carol@docs")).toContain("not sent");
	expect(mesh.writeRefusal(bob.address)).toBeUndefined();
	await open(mesh, Bun.randomUUIDv7(), () => cwd, sessionId);
	await until(() => mesh.address === SELF);
	both();
	await heardOut();
	expect(mesh.writeRefusal(carol.address)).toContain("not sent");
	expect(mesh.writeRefusal("bob@web")).toBeUndefined();
});

test("reading another project of an accepted owner closes only shared mail, also on resume", async () => {
	const other = world.repo(`private-${count}`, { origin: "https://github.com/acme/legal" });
	expect(mesh.peerMailEnabled()).toBe(true);
	expect(await readReason("read", { path: path.join(other, "README.md") }, mesh.holdScope(cwd)!)).toBeUndefined();
	expect(mesh.peerMailEnabled()).toBe(false);
	await open(mesh, sessionId, () => cwd);
	await until(() => mesh.address === SELF);
	expect(mesh.peerMailEnabled()).toBe(false);
	expect(mesh.writeRefusal(PEER)).toBeUndefined();
});

test("a message the relay calls released does not start the count of replies again", async () => {
	await arrive({ hops: 7 }, true);
	expect((await write("next")).hops).toBe(8);
});

test("an exchange longer than replies are counted goes on, and is still a frame the relay reads", async () => {
	await arrive({ hops: MOST_HOPS });
	expect((await write("next")).hops).toBe(MOST_HOPS);
});

describe("a write no `write` result shows", () => {
	test("from `eval` is told as a fact once that has run", async () => {
		mesh.toolStarted("cell", "eval");
		mesh.toolStarted("inner", "write");
		await write("from a cell");
		mesh.toolEnded("inner");
		expect(mesh.takeSent(PEER)).toBeUndefined();
		mesh.toolEnded("cell");
		expect(mesh.takeFacts()).toStartWith(`Sent to ${PEER}.`);
	});

	test("from a shell too, while a `write` shows its own", async () => {
		mesh.toolStarted("shell", "bash");
		await write("from a shell");
		mesh.toolEnded("shell");
		expect(mesh.takeFacts()).toStartWith(`Sent to ${PEER}.`);
		mesh.toolStarted("direct", "write");
		await write("directly");
		mesh.toolEnded("direct");
		expect(mesh.takeFacts()).toBeUndefined();
		expect(mesh.takeSent(PEER)).toMatchObject({ outcome: "sent" });
	});
});

describe("a file this conversation changed", () => {
	/** The relay lists the desktop, with a claim on the file made so long ago. */
	const claimed = async (ago?: number) => {
		const work = ago === undefined ? [] : [{ repo: "github.com/acme/web", claimed: true, since_s: ago / 1000, paths: ["src/api.ts"] }];
		say({ t: "presence", project: "web", peers: [{ member: "alice", conversations: [{ address: PEER, state: "idle", work }] }] });
		await heardOut();
	};
	const back = async () => {
		const before = heard.filter(({ t }) => t === "hello").length;
		socket.close();
		await until(() => heard.filter(({ t }) => t === "hello").length > before);
		await heardOut();
	};
	beforeEach(() => mesh.changedFiles(["src/api.ts"], cwd, true));
	afterEach(() => void setSystemTime());

	test("is for the one who claimed it in sight of that to ask about", async () => {
		setSystemTime(Date.now() + 15_000);
		await claimed(1000);
		expect(mesh.takeFacts()).toContain("They came after you: go on");
	});

	test("is for this one to ask about when it was claimed while the connection had stalled", async () => {
		setSystemTime(Date.now() + 25_000);
		await claimed(10_000);
		expect(mesh.takeFacts()).toContain("Before you go on, ask them");
	});

	test("is for this one to ask about when it was claimed while nobody had vouched for this machine", async () => {
		welcome(false);
		for (let beat = 0; beat < 4; beat++) {
			setSystemTime(Date.now() + 15_000);
			say({ t: "pong" });
			await heardOut();
		}
		welcome();
		await claimed(20_000);
		expect(mesh.takeFacts()).toContain("Before you go on, ask them");
	});

	for (const [what, read] of [["at once", false], ["after what it had sent before", true]] as const) {
		test(`is for this one to ask about when it was claimed while the laptop slept, and the relay hangs up ${what}`, async () => {
			setSystemTime(Date.now() + HOUR);
			if (read) await claimed();
			await back();
			await claimed(HOUR / 2);
			expect(mesh.takeFacts()).toContain("Before you go on, ask them");
		});
	}

	test("is noted for a resume when a run ends and when the relay is left, and not again when nothing was changed since", async () => {
		const noted = () => notes.flatMap(note => ("changed" in note ? [(note.changed as { path: string }[]).map(({ path }) => path)] : []));
		mesh.runEnded(true);
		expect(noted()).toEqual([]);
		for (const _ of ["run", "another"]) mesh.runEnded(false);
		expect(noted()).toEqual([["src/api.ts"]]);
		await mesh.changedFiles(["src/app.ts"], cwd, true);
		mesh.leaveRelay();
		expect(noted()).toEqual([["src/api.ts"], ["src/api.ts", "src/app.ts"]]);
	});
});

test("a claim the relay does not answer says that it does not know who else is at work on it, and tells once it does", async () => {
	const changed = () => say({ t: "presence", project: "web", peers: [{ member: "alice", conversations: [{ address: PEER, state: "idle", work: [{ repo: "github.com/acme/web", claimed: false, since_s: 60, paths: ["docs/plan.md"] }] }] }] });
	expect(await mesh.claim(undefined, ["lib"], cwd)).toContain("Nobody else is at work on it");
	stalled = 0;
	mesh.heartbeat();
	await until(() => (stalled ?? 0) > 0);
	const answer = await mesh.claim(undefined, ["docs/plan.md"], cwd);
	expect(answer).toContain("who else is at work on it is not known");
	expect(answer).not.toContain("Nobody else is at work on it");
	// What was under way already says nothing of the time since.
	say({ t: "pong" });
	stalled--;
	await heardOut();
	changed();
	await heardOut();
	expect(mesh.takeFacts()).toBeUndefined();
	for (; stalled > 0; stalled--) say({ t: "pong" });
	stalled = undefined;
	let told: string | undefined;
	await until(() => (told = mesh.takeFacts()) !== undefined);
	expect(told).toMatch(/Also at work on it: `alice@desktop\.1` changed `docs\/plan\.md` .*Before you go on, ask them/);
	// Asked for on the spot, it is part of the answer.
	expect(await mesh.claim(undefined, ["docs"], cwd)).toMatch(/Also at work on it: `alice@desktop\.1` changed .*Before you start, ask them/);
	await heardOut();
	expect(mesh.takeFacts()).toBeUndefined();
});

test("claims made at once are no more than a conversation can have", async () => {
	const answers = await Promise.all(Array.from({ length: MAX_CLAIMS + 2 }, (_, n) => mesh.claim(undefined, [`part-${n}`], cwd)));
	expect(answers.filter(text => text.startsWith("Claimed"))).toHaveLength(MAX_CLAIMS);
});

describe("what is somebody else's", () => {
	const SECRET = "github.com/carol/secret";
	const live = () => path.join(mesh.root, "live", `${other.pid}.json`);
	let other: Bun.Subprocess;
	beforeEach(() => {
		other = Bun.spawn(["sleep", "60"]);
		// Known already, so that no host is asked.
		world.file(path.join(mesh.root, "public.json"), JSON.stringify({ [SECRET]: { public: false, at: Date.now() } }));
	});
	afterEach(() => other.kill());

	/** The conversation of another omp on this machine, as its plugin has it on record. */
	const says = (record: SessionRecord) => {
		world.file(live(), JSON.stringify({ sessionId: "other", relay: record.relay, held: false, start: processStart(other.pid) }));
		mesh.sessions.set("other", record);
	};

	test("a session on no relay is written to while it works in what is the person's own", async () => {
		for (const repos of [[], ["github.com/acme/legal"]]) {
			says({ relay: null, repos });
			expect(await mesh.apart(other.pid)).toBeUndefined();
		}
		says({ relay: relay.publicKey });
		expect(await mesh.apart(other.pid)).toBeUndefined();
	});

	test("a session on no relay is kept apart when it worked in a repository of somebody else, or what it works in is not known", async () => {
		says({ relay: null, repos: ["github.com/acme/legal", SECRET] });
		expect(await mesh.apart(other.pid)).toContain(`session ${other.pid} has worked in ${SECRET}, which is somebody else's`);
		says({ relay: null, repos: ["/srv/client"] });
		expect(await mesh.apart(other.pid)).toContain(`session ${other.pid} may have worked in a repository that is somebody else's`);
		// Nobody could say whether this one is public.
		world.file(path.join(mesh.root, "public.json"), JSON.stringify({ "github.com/bob/lib": { public: null, at: Date.now() } }));
		says({ relay: null, repos: ["github.com/bob/lib"] });
		expect(await mesh.apart(other.pid)).toContain(`session ${other.pid} may have worked in a repository that is somebody else's`);
		// An older version has no such field, and an omp without the plugin has no record.
		says({ relay: null });
		expect(await mesh.apart(other.pid)).toContain("is not known");
		rmSync(live());
		expect(await mesh.apart(other.pid)).toContain("is not known");
	});

	test("a session on no relay is no bridge between two: it is kept apart from both", async () => {
		const { dir, settings } = mesh.store!;
		says({ relay: null, repos: [] });
		RelayStore.create(mesh.root, { ...settings, key: generateKey().publicKey }, generateKey());
		expect(await mesh.apart(other.pid)).toContain("does not belong to the same relay");
		// Nor when this conversation's own is no longer the one that is left.
		rmSync(dir, { recursive: true });
		expect(await mesh.apart(other.pid)).toContain("does not belong to the same relay");
		says({ relay: "another" });
		expect(await mesh.apart(other.pid)).toContain("does not belong to the same relay");
	});

	test("a session on no relay goes on being kept apart after a move into such a repository, both ways", async () => {
		const plain = path.dirname(world.file(`moves-${count}/notes.txt`));
		let where = plain;
		const outside = new Mesh(path.dirname(mesh.root));
		await open(outside, "outside", () => where);
		says({ relay: relay.publicKey });
		expect(await outside.apart(other.pid)).toBeUndefined();
		expect(mesh.sessions.get("outside")).toEqual({ relay: null, repos: [] });

		where = world.repo(`moved-${count}`, { origin: `https://${SECRET}` });
		// omp says nothing of a move: a write looks first, and the heartbeat tells the others.
		expect(await outside.apart(other.pid)).toContain(`this session has worked in ${SECRET}`);
		expect(mesh.sessions.get("outside")?.repos).toEqual([SECRET]);
		where = world.repo(`moved-on-${count}`, { origin: "https://git.example.org/client/app" });
		outside.heartbeat();
		await until(() => mesh.sessions.get("outside")?.repos?.length === 2);
		where = plain;
		expect(await outside.apart(other.pid)).toContain("this session has worked in");
		outside.close("bye");
	});

	test("a session on no relay is kept apart when its folder does not say whose it is", async () => {
		const root = world.repo(`untold-${count}`, { origin: "git@ssh.dev.azure.com:v3/client/app/app" });
		const outside = new Mesh(path.dirname(mesh.root));
		// Opened elsewhere, so that no relay is asked for projects added since.
		let where = path.dirname(world.file(`untold-start-${count}/notes.txt`));
		await open(outside, "untold", () => where);
		where = root;
		says({ relay: relay.publicKey });
		expect(await outside.apart(other.pid)).toContain("this session may have worked in a repository that is somebody else's");
		expect(mesh.sessions.get("untold")?.repos).toEqual([root]);
		outside.close("bye");
	});

	test("what a session on no relay worked in goes with its copies, and is not made up for one from before it was noted", async () => {
		const plain = path.dirname(world.file(`copies-${count}/notes.txt`));
		const outside = new Mesh(path.dirname(mesh.root));
		says({ relay: relay.publicKey });
		mesh.sessions.set("original", { relay: null, repos: [SECRET] });
		await open(outside, "copy", () => plain, "original");
		expect(await outside.apart(other.pid)).toContain(`this session has worked in ${SECRET}`);
		mesh.sessions.set("older", { relay: null });
		for (const [id, parent] of [["older", undefined], ["copy of older", "older"]] as const) {
			await open(outside, id, () => cwd, parent);
			expect(await outside.apart(other.pid)).toContain("is not known");
			expect(mesh.sessions.get(id)).toEqual({ relay: null });
		}
		outside.close("bye");
	});

	test("a look at the folder while a conversation is closed leaves its relay on record", async () => {
		mesh.close("bye");
		mesh.heartbeat();
		await Bun.sleep(100);
		expect(mesh.sessions.get(sessionId)?.relay).toBe(relay.publicKey);
	});

	test("another conversation holds for what it has: its mark, its relay or its folder", async () => {
		const held = { kind: "repository" as const, what: SECRET };
		const heldBy = (record: SessionRecord) => (says(record), mesh.holdScope(cwd)?.heldBy(String(other.pid)));
		for (const id of ["other", String(other.pid)]) expect(await mesh.holdScope(cwd)?.heldBy(id)).toBeUndefined();
		expect(await heldBy({ relay: null })).toBeUndefined();
		expect(await heldBy({ relay: relay.publicKey })).toBeUndefined();
		expect(await heldBy({ relay: null, repos: ["github.com/acme/legal"] })).toBeUndefined();
		expect(await heldBy({ relay: relay.publicKey, held })).toEqual(held);
		expect(await heldBy({ relay: null, repos: [SECRET] })).toEqual({ kind: "repository", what: SECRET });
		expect(await heldBy({ relay: "another" })).toEqual({ kind: "transcript", what: "other" });
		expect(await mesh.holdScope(cwd)?.heldBy("other")).toEqual({ kind: "transcript", what: "other" });
	});
});

describe("a write that reaches nobody says which form would", () => {
	test("for anyone@ where only the person is, words that are no address, and the own address", () => {
		expect(mesh.writeRefusal("anyone@web")).toContain("Write to alice@web to reach your person's other agents there");
		for (const address of ["alice", "laptop", "desktop.1", "web", "me", "me@laptop"]) expect(mesh.writeRefusal(address)).toContain("is not an address of a teammate. Write to alice@web");
		expect(mesh.writeRefusal(SELF)).toContain("is this conversation's own address");
	});

	test("but leaves omp's own agents, and names it does not know, to omp", () => {
		for (const address of ["Main", "Explorer", "all", "me@web", "alice@web", PEER]) expect(mesh.writeRefusal(address)).toBeUndefined();
	});
});
