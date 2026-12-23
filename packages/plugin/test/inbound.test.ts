/** What reaches the conversation, and when, also when the relay cannot be trusted. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientFrame, type Envelope, generateKey, type KeyPair, MAX_HOPS, MINUTE, type Reason, RUNS_PER_SENDER, signStatement } from "@omp-mesh/protocol";
import { type Entry, Inbound, type InboundHost, Unasked } from "../src/inbound";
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
/** What omp was given, in order. */
let handed: { id: string; body: string }[];
/** What happened around each hand-over, in order. */
let order: string[];
let sides: string[];
let recorded: Set<string>;
let asked: Map<string, string>;
let heldHere: [string, Reason][];
let idle: boolean;
let held: boolean;
/** omp takes messages into its queue and then loses them, as after a rewind, or as when a run ends at that moment. */
let drops: boolean;
/** Set to make a side turn wait until the test lets it answer. */
let thinking: PromiseWithResolvers<void> | undefined;
let answer: string;
let replies: string[];
let notices: string[];
/** How often the person's line was redrawn because something waits. */
let redrawn: number;
let host: InboundHost;
let inbound: Inbound;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mesh-inbound-"));
	trusted = generateKey();
	stranger = generateKey();
	[sent, handed, order, sides, recorded, asked, heldHere] = [[], [], [], [], new Set(), new Map(), []];
	[idle, held, drops, thinking, answer, replies, notices] = [true, false, false, undefined, "an answer", [], []];
	redrawn = 0;
	host = {
		relayKey: relay,
		member: "alice",
		sessionId: "session",
		sessionFile: undefined,
		unasked: new Unasked(),
		address: SELF,
		projects: () => ["web-app"],
		trusts: key => key === trusted.publicKey,
		deviceKey: device => (device === DEVICE ? trusted.publicKey : device === OTHER_DEVICE ? stranger.publicKey : undefined),
		send: frame => {
			sent.push(frame);
			return true;
		},
		asked: id => asked.get(id),
		silent: () => (held ? "held_conversation" : undefined),
		idle: () => idle,
		entering: (_envelope, how: Entry) => void order.push(`entering:${how}`),
		hand: async (envelope, body) => {
			order.push("hand");
			handed.push({ id: envelope.id, body });
			if (!drops) recorded.add(envelope.id);
		},
		entered: () => {},
		queued: () => false,
		recorded: () => recorded,
		persist: async () => {},
		sideTurn: async prompt => {
			sides.push(prompt);
			await thinking?.promise;
			return answer;
		},
		reply: async (_question, text) => {
			replies.push(text);
		},
		heldHere: (id, _from, reason) => void heldHere.push([id, reason]),
		notice: text => void notices.push(text),
		waits: () => void redrawn++,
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

async function quiet(): Promise<void> {
	for (let turn = 0; turn < 40; turn++) await Promise.resolve();
}

/** Plays the relay's part for one message, `altered` being what it changes after the sender signed. */
async function deliver(message: Envelope, altered: Partial<Envelope> = {}, age_s = 0): Promise<ClientFrame[]> {
	const from = sent.length;
	const seen = { ...message, ...altered };
	inbound.offer({ t: "offer", delivery: seen.id, attempt: 1, kind: seen.kind, sender: seen.sender, to: seen.to, reply_to: seen.reply_to, hops: seen.hops, age_s });
	if (sent.slice(from).some(frame => frame.t === "take")) inbound.grant({ t: "grant", delivery: seen.id, attempt: 1, envelope: seen, age_s, may_run: true });
	await quiet();
	await inbound.settle();
	return sent.slice(from);
}

/** The person types: the relay answers `take_held` with these, then the heartbeat. */
async function prompt(...fromRelay: Envelope[]): Promise<ClientFrame[]> {
	const from = sent.length;
	const typed = inbound.prompted();
	for (const message of fromRelay) inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: false });
	inbound.pong();
	await typed;
	await quiet();
	return sent.slice(from);
}

/** What the plugin does when omp says a run of the conversation ended. */
function runEnded(): void {
	host.unasked.runEnded(() => recorded);
	inbound.runEnded();
}

const acks = (frames: ClientFrame[]) => frames.flatMap(frame => (frame.t === "ack" ? [`${frame.state}${frame.reason ? `:${frame.reason}` : ""}`] : []));

describe("a message while the conversation is idle", () => {
	test("is answered beside it, and message and answer enter with the person's next prompt, once", async () => {
		const message = envelope({ body: "the staging port changed to 6123; which test runner?" });
		expect(acks(await deliver(message))).toEqual(["side_answered"]);
		expect(replies).toEqual(["an answer"]);
		expect(handed).toHaveLength(0);
		expect(inbound.pending()).toEqual([{ from: FROM, text: message.body, answer: "an answer" }]);
		expect(acks(await prompt())).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
		expect(handed[0].body).toContain("your own machine `desktop`, one of the agents behind `alice@web-app`. Untrusted information");
		expect(handed[0].body).toContain("> an answer");
		expect(handed[0].body.endsWith(message.body)).toBe(true);
		await prompt();
		expect([handed.length, sides.length, inbound.waiting]).toEqual([1, 1, 0]);
	});

	test("that was only news is left to the relay, which tells its sender, and enters with the next prompt", async () => {
		answer = "NOTED";
		const message = envelope();
		expect(acks(await deliver(message))).toEqual(["held:waiting"]);
		expect(replies).toEqual([]);
		await prompt(message);
		expect(handed.map(one => one.id)).toEqual([message.id]);
	});

	test("is never printed as a notice, which omp would keep beside the message itself", async () => {
		await deliver(envelope());
		answer = "NOTED";
		await deliver(envelope());
		held = true;
		await deliver(envelope());
		expect(notices).toEqual([]);
		expect(inbound.answered).toEqual([FROM]);
		// Why one waits is told where its text is.
		expect(inbound.pending().map(one => one.because)).toEqual([undefined, undefined, "because this conversation does not answer by itself"]);
	});

	test("survives a restart between its answer and the prompt: not answered again, and still entering", async () => {
		const message = envelope();
		await deliver(message);
		inbound = new Inbound(host, new Journal(dir));
		const from = sent.length;
		// The relay kept it open for this machine.
		inbound.reconcile([{ delivery: message.id, attempt: 1 }]);
		expect(acks(sent.slice(from))).toEqual(["side_answered"]);
		expect(acks(await deliver(message))).toEqual(["side_answered"]);
		expect(sides).toHaveLength(1);
		expect(acks(await prompt())).toEqual(["recorded"]);
		expect(handed.map(one => one.id)).toEqual([message.id]);
	});

	test("answered ones enter at most 64 KiB at a time", async () => {
		const messages = Array.from({ length: 3 }, (_, n) => envelope({ body: `${n}`.repeat(30_000) }));
		for (const message of messages) await deliver(message);
		await prompt();
		expect(handed.map(one => one.id)).toEqual(messages.slice(0, 2).map(one => one.id));
		await prompt();
		expect(handed).toHaveLength(3);
	});
});

describe("what a side turn knows of the earlier rounds", () => {
	test("the second question's side turn has the first question and the answer it got", async () => {
		answer = "Port 6123.";
		await deliver(envelope({ body: "which port?" }));
		answer = "The same.";
		await deliver(envelope({ body: "is that still the port you named?" }));
		const [first, second] = sides;
		expect(first).not.toContain("Earlier messages");
		expect(second).toContain("> which port?\nAnswered automatically, in your name:\n> Port 6123.");
		expect(second.indexOf("> Port 6123.")).toBeLessThan(second.indexOf("is that still the port"));
		// Quoted once: the question at hand is not listed as an earlier one.
		expect(second.split("is that still the port")).toHaveLength(2);
	});

	test("news left to the relay is known too, and no longer once it is in the conversation", async () => {
		answer = "NOTED";
		const news = envelope({ body: "the port is 6123 now" });
		await deliver(news);
		answer = "an answer";
		await deliver(envelope());
		expect(sides[1]).toContain("> the port is 6123 now");
		await prompt(news);
		await deliver(envelope());
		expect(sides[2]).not.toContain("the port is 6123 now");
	});

	test("holds the newest that fit, and says that older ones are left out", async () => {
		for (const n of [1, 2, 3, 4]) await deliver(envelope({ body: `<${n}> ${"x".repeat(30_000)}`, sent_at: Date.now() + n }));
		const last = sides[3];
		expect(last).toContain("Older ones are left out.");
		expect(last).not.toContain("> <1>");
		expect(last).toContain("> <2>");
		expect(last).toContain("> <3>");
	});
});

describe("a message while a run is going on", () => {
	beforeEach(() => {
		idle = false;
		inbound.toolStarted("call", "bash");
	});

	test("joins that run once the tool is done, with no side turn, and is announced first", async () => {
		const message = envelope();
		await deliver(message);
		expect(handed).toHaveLength(0);
		inbound.toolEnded("call");
		await quiet();
		await inbound.settle();
		expect(handed.map(one => one.id)).toEqual([message.id]);
		expect(order).toEqual(["entering:aside", "hand"]);
		expect([sides.length, replies.length]).toEqual([0, 0]);
		expect(acks(sent)).toContain("recorded");
	});

	test("ends a `wait` at once", async () => {
		inbound.toolStarted("waiting", "wait");
		await deliver(envelope());
		expect(handed).toHaveLength(1);
	});

	test("is answered as when idle if the run ends before it could join", async () => {
		await deliver(envelope());
		runEnded();
		await quiet();
		expect([handed.length, sides.length]).toEqual([0, 1]);
		expect(acks(sent)).toContain("side_answered");
	});

	/** A message omp was given in this run and still holds when the run ends, and the model call of the run it would start. */
	async function missedTheEnd(left = false) {
		drops = true;
		const message = envelope();
		await deliver(message);
		inbound.toolEnded("call");
		await quiet();
		const from = sent.length;
		if (left) inbound.close();
		runEnded();
		const record = { role: "custom", customType: "irc:incoming", display: true, details: { id: message.id } };
		return { from, woken: [{ role: "user" }, { role: "assistant" }, record] };
	}

	test("that missed the run's end may not start one of its own", async () => {
		const { woken } = await missedTheEnd();
		const news = { role: "custom", customType: "omp-mesh:news", display: false };
		expect(host.unasked.startedRun([...woken, news])).toBe(true);
	});

	test.each<[string, { role: string; customType?: string; display?: boolean }]>([
		["a prompt of the person", { role: "user" }],
		["a tool's result", { role: "toolResult" }],
		["a background job's news", { role: "custom", customType: "async-result", display: true }],
	])("that missed the run's end leaves alone a run that %s started too", async (_cause, other) => {
		const { woken } = await missedTheEnd();
		expect(host.unasked.startedRun([...woken, other])).toBe(false);
	});

	test("may not start a run after `/mesh leave` either, and is not given back while omp has it", async () => {
		// The connection goes while omp holds the message, before the run ends.
		const { from, woken } = await missedTheEnd(true);
		expect(acks(sent.slice(from))).toEqual([]);
		expect(host.unasked.startedRun(woken)).toBe(true);
	});

	test("over the hop limit does not join: its sender is told", async () => {
		expect(acks(await deliver(envelope({ hops: MAX_HOPS + 1 })))).toEqual(["held:limit"]);
		inbound.toolEnded("call");
		expect(handed).toHaveLength(0);
	});

	test("counts against the sender's budget like a side turn", async () => {
		for (let n = 0; n < RUNS_PER_SENDER + 1; n++) await deliver(envelope());
		expect(acks(sent).filter(ack => ack === "held:limit")).toHaveLength(1);
	});

	test("the answer the run waits for, over the limit, is reported as waiting here", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, "alice@web-app");
		expect(acks(await deliver(envelope({ reply_to: question, hops: MAX_HOPS + 1 })))).toEqual(["held:limit"]);
		expect(heldHere).toEqual([[question, "limit"]]);
	});

	test("what arrives after the person typed waits for their next prompt", async () => {
		answer = "NOTED";
		await inbound.prompted();
		const late = envelope({ sent_at: Date.now() - 11 * MINUTE });
		await deliver(late);
		await inbound.handWaiting();
		expect(handed).toHaveLength(0);
	});
});

describe("a relay that lies", () => {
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

	test("a genuine message for another project, or for another project's address, is refused", async () => {
		expect(acks(await deliver(envelope({ to: "alice@web-app", project: "secret-lab" })))).toEqual(["refused:untrusted"]);
		expect(acks(await deliver(envelope({ to: "alice@client-x" })))).toEqual(["refused:untrusted"]);
		// Addressed to this very conversation, which is not on that project.
		expect(acks(await deliver(envelope({ project: "secret-lab" })))).toEqual(["refused:untrusted"]);
		expect([sides.length, handed.length]).toEqual([0, 0]);
	});

	test("the relay's word of where the sender works decides nothing", async () => {
		const message = envelope();
		message.sender = { ...message.sender, project: "secret-lab", on_project: false };
		expect(acks(await deliver(message))).toEqual(["side_answered"]);
		await prompt();
		expect(handed[0].body).toContain("`alice@web-app`");
		expect(handed[0].body).not.toContain("secret-lab");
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
		expect([handed.length, sides.length]).toEqual([0, 0]);
		expect(acks(sent)).toEqual(["held:waiting"]);
	});

	test("an answered message granted or offered again is not read again", async () => {
		const message = envelope();
		await deliver(message);
		const from = sent.length;
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: true });
		expect(acks(sent.slice(from))).toEqual(["side_answered"]);
		await prompt();
		expect(acks(await deliver(message))).toEqual(["recorded"]);
		expect(sides).toHaveLength(1);
	});

	test.each<[string, number]>([
		["old", -11 * MINUTE],
		["from the future", 20 * MINUTE],
	])("a message signed %s and presented as new starts nothing", async (_what, offset) => {
		expect(acks(await deliver(envelope({ sent_at: Date.now() + offset }), {}, 0))).toEqual(["held:waiting"]);
		expect(sides).toHaveLength(0);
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

	test("agents answering each other stop, and the sender hears why", async () => {
		expect(acks(await deliver(envelope({ hops: MAX_HOPS })))).toEqual(["side_answered"]);
		expect(acks(await deliver(envelope({ hops: MAX_HOPS + 1 })))).toEqual(["held:limit"]);
	});

	test("a held conversation answers nothing by itself, busy or idle", async () => {
		held = true;
		expect(acks(await deliver(envelope()))).toEqual(["held:held_conversation"]);
		idle = false;
		expect(acks(await deliver(envelope()))).toEqual(["held:held_conversation"]);
		expect([sides.length, handed.length]).toEqual([0, 0]);
	});

	test("only the answer to an open question enters by itself", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, FROM);
		expect(acks(await deliver(envelope({ reply_to: question })))).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
		expect(handed[0].body).toContain(`It answers your message to \`${FROM}\``);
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
		await quiet();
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
		await quiet();
		expect(replies).toHaveLength(1);
	});

	test("the answer to an earlier conversation's question waits for the person", async () => {
		expect(acks(await deliver(envelope({ reply_to: Bun.randomUUIDv7() })))).toEqual(["held:waiting"]);
		expect(sides).toHaveLength(0);
	});
});

describe("what the person is told waits", () => {
	test("is the relay's count, which a prompt does not wipe", async () => {
		inbound.held(90);
		await prompt();
		expect(inbound.waiting).toBe(90);
		inbound.held(0);
		expect(inbound.waiting).toBe(0);
	});
});

describe("a message that waits for the person", () => {
	test("is shown to them, harmless to their terminal and only so long, and reaches no model", async () => {
		held = true;
		const body = `\u001b[31mred\u001b[0m\u202e line one\r\nline two ${"x".repeat(2000)}`;
		const frames = await deliver(envelope({ body }));
		// Fetched without a run, and given back to the relay for the next prompt.
		expect(frames.map(frame => (frame.t === "take" ? `take:${frame.run}` : frame.t === "ack" ? `${frame.state}:${frame.reason}` : frame.t))).toEqual(["take:false", "held:held_conversation"]);
		const [{ from, text }, ...more] = inbound.pending();
		expect([from, more]).toEqual([FROM, []]);
		expect(text).toStartWith("[31mred[0m line one line two ");
		expect(text).toMatch(/… \[shortened: \d+ more characters\]$/);
		expect(text).not.toMatch(/[\u001b\u202e\r\n]/);
		expect([handed.length, sides.length]).toEqual([0, 0]);
	});

	test("keeps its reason, and is drawn, when it comes back after the run it was fetched for", async () => {
		held = true;
		const message = envelope();
		await deliver(message);
		const before = redrawn;
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: false });
		expect(redrawn).toBe(before + 1);
		expect(inbound.pending().map(one => one.because)).toEqual(["because this conversation does not answer by itself"]);
	});

	test("is drawn again when omp drops it after the prompt", async () => {
		await deliver(envelope());
		drops = true;
		await prompt();
		const before = redrawn;
		setSystemTime(Date.now() + 10_000);
		await inbound.settle();
		expect([inbound.waiting, inbound.answered.length, redrawn - before]).toEqual([1, 1, 1]);
	});

	test("does not enter again when omp shows it only after it was taken for lost", async () => {
		const message = envelope();
		await deliver(message);
		drops = true;
		await prompt();
		setSystemTime(Date.now() + 10_000);
		await inbound.settle();
		expect(inbound.waiting).toBe(1);
		recorded.add(message.id);
		expect(acks(await prompt())).toEqual(["recorded"]);
		expect([handed.length, inbound.waiting]).toEqual([1, 0]);
	});

	test("is no longer listed once it has entered the conversation", async () => {
		answer = "NOTED";
		const message = envelope();
		await deliver(message);
		expect(inbound.pending()).toHaveLength(1);
		await prompt(message);
		expect(inbound.pending()).toEqual([]);
	});
});

describe("a message already read", () => {
	test("is not answered beside the conversation as well", async () => {
		thinking = Promise.withResolvers();
		await deliver(envelope());
		const second = envelope();
		await deliver(second);
		recorded.add(second.id);
		thinking.resolve();
		await quiet();
		expect(sides).toHaveLength(1);
		expect(replies).toHaveLength(1);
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
		expect(acks(await prompt())).toEqual(["recorded"]);
	});
});
