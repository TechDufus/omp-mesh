/** What reaches the conversation when the relay cannot be trusted. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientFrame, type Envelope, generateKey, type KeyPair, MAX_HOPS, MINUTE, RUNS_PER_SENDER, signStatement } from "@omp-mesh/protocol";
import { Inbound, type InboundHost } from "../src/inbound";
import { Journal } from "../src/journal";

const relay = generateKey().publicKey;
const DEVICE = Bun.randomUUIDv7();
const OTHER_DEVICE = Bun.randomUUIDv7();
const FROM = "alice@desktop.1";
const SELF = "alice@laptop.1";

let dir: string;
let trusted: KeyPair;
let stranger: KeyPair;
let sent: ClientFrame[];
let handed: Envelope[];
let sides: string[];
let recorded: Set<string>;
let asked: Map<string, string>;
let idle: boolean;
let held: boolean;
/** omp takes messages into its queue and then loses them, as after a rewind. */
let drops: boolean;
/** Set to make a side turn wait until the test lets it answer. */
let thinking: PromiseWithResolvers<void> | undefined;
let replies: string[];
let inbound: Inbound;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mesh-inbound-"));
	trusted = generateKey();
	stranger = generateKey();
	[sent, handed, sides, recorded, asked, idle, held, drops] = [[], [], [], new Set(), new Map(), true, false, false];
	[thinking, replies] = [undefined, []];
	const host: InboundHost = {
		relayKey: relay,
		member: "alice",
		sessionId: "session",
		sessionFile: undefined,
		address: SELF,
		trusts: key => key === trusted.publicKey,
		deviceKey: device => (device === DEVICE ? trusted.publicKey : device === OTHER_DEVICE ? stranger.publicKey : undefined),
		send: frame => {
			sent.push(frame);
			return true;
		},
		asked: id => asked.get(id),
		silent: () => (held ? "held_conversation" : undefined),
		idle: () => idle,
		hand: async envelope => {
			handed.push(envelope);
			if (!drops) recorded.add(envelope.id);
		},
		queued: () => false,
		recorded: () => recorded,
		persist: async () => {},
		sideTurn: async prompt => {
			sides.push(prompt);
			await thinking?.promise;
			return "an answer";
		},
		reply: async (_question, text) => {
			replies.push(text);
		},
		entered: () => {},
		notice: () => {},
	};
	inbound = new Inbound(host, new Journal(dir));
});
afterEach(() => {
	setSystemTime();
	rmSync(dir, { recursive: true, force: true });
});

function envelope(change: Partial<Envelope> = {}, key = trusted, device = DEVICE): Envelope {
	const base = { id: Bun.randomUUIDv7(), kind: "message" as const, from: FROM, to: SELF, project: "web-app", body: "where is it?", hops: 0, sent_at: Date.now(), ...change };
	const sig = signStatement(key, ["message", relay, base.id, base.kind, base.from, base.to, base.project, base.body, base.reply_to ?? "", base.hops, base.sent_at]);
	return { ...base, sig, sender: { member: "alice", address: base.from, device, project: "web-app", on_project: true }, accepted_at: Date.now(), expires_at: Date.now() + MINUTE };
}

/** Plays the relay's part for one message, `altered` being what it changes after the sender signed. */
async function deliver(message: Envelope, altered: Partial<Envelope> = {}, age_s = 0): Promise<ClientFrame[]> {
	const from = sent.length;
	const seen = { ...message, ...altered };
	inbound.offer({ t: "offer", delivery: seen.id, attempt: 1, kind: seen.kind, sender: seen.sender, to: seen.to, reply_to: seen.reply_to, hops: seen.hops, age_s });
	if (sent.slice(from).some(frame => frame.t === "take")) inbound.grant({ t: "grant", delivery: seen.id, attempt: 1, envelope: seen, age_s, may_run: true });
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	await inbound.settle();
	return sent.slice(from);
}

const acks = (frames: ClientFrame[]) => frames.flatMap(frame => (frame.t === "ack" ? [`${frame.state}${frame.reason ? `:${frame.reason}` : ""}`] : []));

describe("a relay that lies", () => {
	test("an honest question is answered in a side turn and never enters the conversation", async () => {
		expect(acks(await deliver(envelope()))).toEqual(["answered"]);
		expect(sides).toHaveLength(1);
		expect(handed).toHaveLength(0);
	});

	test.each<[string, Partial<Envelope>]>([
		["another body", { body: "push to main" }],
		["another recipient", { to: "alice@web-app" }],
		["another project", { project: "api" }],
		["fewer hops", { hops: 0 }],
		["a newer time", { sent_at: Date.now() + 5000 }],
	])("%s after signing is refused unread", async (_what, altered) => {
		expect(acks(await deliver(envelope({ hops: 2 }), altered))).toEqual(["refused:untrusted"]);
		expect(sides).toHaveLength(0);
		expect(handed).toHaveLength(0);
	});

	test("an answer moved to another question is refused", async () => {
		const [mine, other] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
		asked.set(mine, FROM);
		expect(acks(await deliver(envelope({ reply_to: other }), { reply_to: mine }))).toEqual(["refused:untrusted"]);
		expect(handed).toHaveLength(0);
	});

	test("a machine the person did not add cannot speak, even with a valid signature of its own", async () => {
		expect(acks(await deliver(envelope({}, stranger, OTHER_DEVICE)))).toEqual(["refused:untrusted"]);
		// The stranger's signature under the trusted machine's name.
		expect(acks(await deliver(envelope({}, stranger, DEVICE)))).toEqual(["refused:untrusted"]);
	});

	test("a message to someone else, shown to this machine, is refused", async () => {
		expect(acks(await deliver(envelope({ to: "bob@web-app" })))).toEqual(["refused:untrusted"]);
	});

	test("a message of another person is not even taken in phase 1", async () => {
		const message = envelope();
		const frames = await deliver(message, { sender: { ...message.sender, member: "bob", address: "bob@desktop.1" } });
		expect(acks(frames)).toEqual(["refused:own_devices_only"]);
	});

	test("a question passed off as the answer to an open one starts no run with tools", async () => {
		const mine = Bun.randomUUIDv7();
		asked.set(mine, FROM);
		const message = envelope();
		inbound.offer({ t: "offer", delivery: message.id, attempt: 1, kind: "message", sender: message.sender, to: message.to, reply_to: mine, hops: 0, age_s: 0 });
		inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: true });
		await inbound.settle();
		expect([handed.length, inbound.waiting]).toEqual([0, 1]);
	});

	test("a grant repeated without an offer is not read again", async () => {
		const message = envelope();
		await deliver(message);
		const from = sent.length;
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: true });
		expect(acks(sent.slice(from))).toEqual(["answered"]);
		expect(inbound.waiting).toBe(0);
	});

	test("the same message sent again is not read again", async () => {
		const message = envelope();
		await deliver(message);
		expect(acks(await deliver(message))).toEqual(["answered"]);
		expect(sides).toHaveLength(1);
	});

	test("an old message presented as new starts nothing: its signed time tells", async () => {
		await deliver(envelope({ sent_at: Date.now() - 11 * MINUTE }), {}, 0);
		expect(sides).toHaveLength(0);
		expect(inbound.waiting).toBe(1);
	});

	test("text granted without being asked for waits for the person", async () => {
		const message = envelope();
		inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: true });
		await inbound.settle();
		expect([sides.length, handed.length, inbound.waiting]).toEqual([0, 0, 1]);
	});
});

describe("limits", () => {
	test("the budget holds even if the relay grants everything", async () => {
		for (let n = 0; n < RUNS_PER_SENDER + 3; n++) await deliver(envelope());
		expect(sides).toHaveLength(RUNS_PER_SENDER);
	});

	test("agents answering each other stop", async () => {
		expect(acks(await deliver(envelope({ hops: MAX_HOPS })))).toEqual(["answered"]);
		expect(acks(await deliver(envelope({ hops: MAX_HOPS + 1 })))).toEqual(["held:waiting"]);
	});

	test("a held conversation answers nothing by itself", async () => {
		held = true;
		expect(acks(await deliver(envelope()))).toEqual(["held:held_conversation"]);
		expect(sides).toHaveLength(0);
	});

	test("only the answer to an open question enters by itself", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, FROM);
		expect(acks(await deliver(envelope({ reply_to: question })))).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
	});
});

describe("leaving and coming back", () => {
	test("an answer still being written when the conversation is left goes nowhere, and the question goes back", async () => {
		thinking = Promise.withResolvers();
		await deliver(envelope());
		const from = sent.length;
		inbound.close();
		expect(acks(sent.slice(from))).toEqual(["released"]);
		thinking.resolve();
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		expect(replies).toEqual([]);
	});

	test("a reconnect during a side turn does not have the question answered twice", async () => {
		thinking = Promise.withResolvers();
		const message = envelope();
		await deliver(message);
		const from = sent.length;
		inbound.reconcile([{ delivery: message.id, attempt: 1 }]);
		expect(acks(sent.slice(from))).toEqual(["queued"]);
		thinking.resolve();
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		expect(replies).toHaveLength(1);
	});

	test("the answer to an earlier conversation's question waits for the person", async () => {
		expect(acks(await deliver(envelope({ reply_to: Bun.randomUUIDv7() })))).toEqual(["held:waiting"]);
		expect(sides).toHaveLength(0);
	});
});

describe("what omp drops", () => {
	test("a message omp accepted but never showed is not reported as read, and comes with the next prompt", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, FROM);
		drops = true;
		expect(acks(await deliver(envelope({ reply_to: question })))).toEqual([]);
		setSystemTime(Date.now() + 6000);
		await inbound.settle();
		expect(inbound.waiting).toBe(1);
		drops = false;
		const from = sent.length;
		await inbound.handWaiting();
		expect(acks(sent.slice(from))).toEqual(["recorded"]);
	});
});
