/** What reaches the conversation, and when, also when the relay cannot be trusted. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientFrame, type Envelope, generateKey, HOUR, type KeyPair, MINUTE, MOST_HOPS, RUNS_TOTAL, signStatement } from "@omp-mesh/protocol";
import { type Entry, Inbound, type InboundHost, Owed } from "../src/inbound";
import { Journal } from "../src/journal";
import { processStart } from "../src/local";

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
let recorded: Set<string>;
let asked: Map<string, string>;
/** What was said to wait here that a question may be waiting for: the question it is marked for, and why. */
let heldHere: [string | undefined, string][];
/** Whether a message that waits may answer an open question, as the conversation sees it. */
let mayAnswer: boolean;
/** What the person set as the most runs an hour here; nothing unless a test does. */
let limit: number | undefined;
/** Messages the model can read that may be written back to, and whether each had waited. */
let read: [string, boolean][];
let idle: boolean;
/** Whether the conversation has a model. */
let able: boolean;
/** omp takes messages into its queue and then loses them, as after a rewind, or as when a run ends at that moment. */
let drops: boolean;
let notices: string[];
/** How often the person's line was redrawn because something waits. */
let redrawn: number;
let host: InboundHost;
let inbound: Inbound;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mesh-inbound-"));
	trusted = generateKey();
	stranger = generateKey();
	[sent, handed, order, recorded, asked, heldHere, notices, read] = [[], [], [], new Set(), new Map(), [], [], []];
	limit = undefined;
	mayAnswer = true;
	[idle, able, drops] = [true, true, false];
	redrawn = 0;
	host = {
		relayKey: relay,
		member: "alice",
		sessionId: "session",
		sessionFile: undefined,
		get maxRunsPerHour() {
			return limit;
		},
		address: SELF,
		projects: () => ["web-app"],
		trusts: key => key === trusted.publicKey,
		deviceKey: device => (device === DEVICE ? trusted.publicKey : device === OTHER_DEVICE ? stranger.publicKey : undefined),
		send: frame => {
			sent.push(frame);
			return true;
		},
		publishStatus: () => inbound.statusSent(),
		read: (envelope, late) => void read.push([envelope.id, late]),
		asked: id => asked.get(id),
		able: () => able,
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
		heldHere: (message, wait) => {
			if (mayAnswer) heldHere.push([message.reply_to, wait]);
			return mayAnswer;
		},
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

/** Signed so long ago that it may start nothing: it waits for the person. */
const expired = (change: Partial<Envelope> = {}) => envelope({ sent_at: Date.now() - 25 * HOUR, ...change });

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

/** A message that waits for the person while nobody is at work here. */
const news = (change: Partial<Envelope> = {}) => envelope({ kind: "progress", ...change });
/** omp is started again, or another one is on this machine: of what was before it knows what is on the disk. */
const restart = () => void (inbound = new Inbound(host, new Journal(dir)));
/** The relay lists these as all that waits. */
const listed = (...messages: Envelope[]) => inbound.held(messages.length, messages.map(({ id }) => ({ delivery: id, from: FROM, age_s: 1, why: "other" })));
/** A message sent a while ago. */
const old = (change: Partial<Envelope> = {}) => envelope({ sent_at: Date.now() - 11 * MINUTE, ...change });

const acks = (frames: ClientFrame[]) => frames.flatMap(frame => (frame.t === "ack" ? [`${frame.state}${frame.reason ? `:${frame.reason}` : ""}`] : []));

describe("a message while the conversation is idle", () => {
	test("enters by itself and wakes the agent, once, asking it to judge what is asked", async () => {
		const message = envelope({ body: "please close issue 12" });
		expect(acks(await deliver(message))).toEqual(["recorded"]);
		expect(order).toEqual(["entering:wake", "hand"]);
		expect(handed[0].body).toContain("your own machine `desktop`, one of the agents behind `alice@web-app`.");
		expect(handed[0].body).toContain("It works for the same person as you. If it asks for something, judge that yourself");
		expect(handed[0].body).toStartWith(`> ${message.body}\n`);
		expect(acks(await deliver(message))).toEqual(["recorded"]);
		await prompt();
		expect([handed.length, inbound.waiting]).toEqual([1, 0]);
	});

	test("for an earlier conversation of this one wakes it too, and says so", async () => {
		await deliver(envelope({ to: "alice@laptop.7" }));
		expect(handed[0].body).toContain("Sent to an earlier conversation, `alice@laptop.7`.");
	});

	test("wakes the agent however old it is, and says how old by the relay's count or the signed time", async () => {
		expect(acks(await deliver(old()))).toEqual(["recorded"]);
		// A relay that says it is new does not make it so, and a sender's clock that is ahead does not either.
		expect(handed[0].body).toContain("Sent 11 minutes ago");
		await deliver(envelope({ sent_at: Date.now() + 2 * MINUTE }), {}, 9 * 60 * 60);
		expect(handed[1].body).toContain("Sent 9 hours ago, and only read now");
		expect(order).toEqual(["entering:wake", "hand", "entering:wake", "hand"]);
	});

	test("waits for the person when there is no model to wake", async () => {
		able = false;
		expect(acks(await deliver(envelope()))).toEqual(["held:waiting"]);
		expect([handed.length, notices.length]).toEqual([0, 0]);
	});

	test("ones that wait enter at most 64 KiB at a time", async () => {
		const messages = Array.from({ length: 3 }, (_, n) => envelope({ body: `${n}`.repeat(30_000) }));
		for (const message of messages) inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: false });
		await prompt();
		expect(handed.map(one => one.id)).toEqual(messages.slice(0, 2).map(one => one.id));
		await prompt();
		expect(handed).toHaveLength(3);
	});
});

describe("a message while a run is going on", () => {
	beforeEach(() => {
		idle = false;
		inbound.toolStarted("call", "bash");
	});

	test("joins that run once the tool is done, and is announced first", async () => {
		const message = envelope();
		await deliver(message);
		expect(handed).toHaveLength(0);
		inbound.toolEnded("call");
		await quiet();
		await inbound.settle();
		expect(handed.map(one => one.id)).toEqual([message.id]);
		expect(order).toEqual(["entering:aside", "hand"]);
		expect(acks(sent)).toContain("recorded");
	});

	test("ends a `wait` at once", async () => {
		inbound.toolStarted("waiting", "wait");
		await deliver(envelope());
		expect(handed).toHaveLength(1);
	});

	test("wakes the agent if the run ends before it could join", async () => {
		await deliver(envelope());
		inbound.runEnded();
		await quiet();
		expect(order).toEqual(["entering:wake", "hand"]);
	});

	test("wakes it also if the run took long, and says how old it is by then", async () => {
		await deliver(envelope());
		setSystemTime(Date.now() + 11 * MINUTE);
		inbound.runEnded();
		await quiet();
		expect(handed[0].body).toContain("Sent 11 minutes ago");
	});

	test("counts against a limit set here like one that wakes the agent", async () => {
		limit = 2;
		for (let n = 0; n < 3; n++) await deliver(envelope());
		expect(acks(sent).filter(ack => ack === "held:limit")).toHaveLength(1);
	});

	test("the answer the run waits for is reported as waiting here when it is too old", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, "alice@web-app");
		expect(acks(await deliver(expired({ reply_to: question })))).toEqual(["held:waiting"]);
		expect(heldHere).toEqual([[question, "waiting"]]);
	});

	describe("over a limit, which the relay tries again every minute", () => {
		/** One more try, as the relay makes it: it says first that nothing waits any more, then offers, then lists it. */
		const tryAgain = async (message: Envelope) => {
			inbound.held(0, []);
			const frames = await deliver(message);
			inbound.held(1, [{ delivery: message.id, from: FROM, age_s: 60, why: "rate" }]);
			return frames;
		};
		beforeEach(async () => {
			idle = true;
			limit = 1;
			await deliver(envelope());
		});

		test("an answer is reported once and its text fetched once, and `/mesh` goes on showing it", async () => {
			const question = Bun.randomUUIDv7();
			asked.set(question, "alice@web-app");
			const answer = envelope({ reply_to: question });
			expect((await tryAgain(answer)).map(frame => frame.t)).toEqual(["take", "ack"]);
			for (let n = 0; n < 3; n++) expect((await tryAgain(answer)).map(frame => frame.t)).toEqual(["ack"]);
			expect(acks(sent).slice(1)).toEqual(Array(4).fill("held:limit"));
			expect(heldHere).toEqual([[question, "limit"]]);
			expect(inbound.pending()).toEqual([expect.objectContaining({ delivery: answer.id, limited: true })]);
			limit = 2;
			expect(acks(await tryAgain(answer))).toEqual(["recorded"]);
			expect(inbound.pending()).toEqual([]);
		});

		test("an answer the relay already lists as waiting when omp comes back is reported all the same", async () => {
			const question = Bun.randomUUIDv7();
			asked.set(question, "alice@web-app");
			const answer = envelope({ reply_to: question });
			inbound.held(1, [{ delivery: answer.id, from: FROM, age_s: 60, why: "rate" }]);
			await tryAgain(answer);
			expect(heldHere).toEqual([[question, "limit"]]);
		});

		test("one that only later turns out to be what a question waits for is reported then", async () => {
			mayAnswer = false;
			const message = envelope();
			await tryAgain(message);
			mayAnswer = true;
			await tryAgain(message);
			await tryAgain(message);
			expect(heldHere).toEqual([[undefined, "limit"]]);
		});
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
		expect(handed).toHaveLength(0);
	});

	test("a genuine message for another project, or for another project's address, is refused", async () => {
		expect(acks(await deliver(envelope({ to: "alice@web-app", project: "secret-lab" })))).toEqual(["refused:untrusted"]);
		expect(acks(await deliver(envelope({ to: "alice@client-x" })))).toEqual(["refused:untrusted"]);
		// Addressed to this very conversation, which is not on that project.
		expect(acks(await deliver(envelope({ project: "secret-lab" })))).toEqual(["refused:untrusted"]);
		expect(handed).toHaveLength(0);
	});

	test("the relay's word of where the sender works decides nothing", async () => {
		const message = envelope();
		message.sender = { ...message.sender, project: "secret-lab", on_project: false };
		expect(acks(await deliver(message))).toEqual(["recorded"]);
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

	test("a message passed off as the answer to an open question is left to the person", async () => {
		const mine = Bun.randomUUIDv7();
		asked.set(mine, FROM);
		const message = envelope();
		inbound.offer({ t: "offer", delivery: message.id, attempt: 1, kind: "message", sender: message.sender, to: message.to, reply_to: mine, hops: 0, age_s: 0 });
		inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: true });
		await inbound.settle();
		expect(handed).toHaveLength(0);
		expect(acks(sent)).toEqual(["held:waiting"]);
	});

	test("a message granted or offered again is not read again", async () => {
		const message = envelope();
		await deliver(message);
		const from = sent.length;
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: true });
		expect(acks(sent.slice(from))).toEqual(["recorded"]);
		await prompt();
		expect(acks(await deliver(message))).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
	});

	test.each<[string, number]>([
		["more than a day ago", -25 * 60 * MINUTE],
		["more than a day ahead", 25 * 60 * MINUTE],
	])("a message signed %s and presented as new starts nothing", async (_what, offset) => {
		expect(acks(await deliver(envelope({ sent_at: Date.now() + offset }), {}, 0))).toEqual(["held:waiting"]);
		expect(handed).toHaveLength(0);
	});

	test("text granted without being asked for waits for the person", async () => {
		const message = envelope();
		inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: true });
		await inbound.settle();
		expect([handed.length, inbound.waiting]).toEqual([0, 1]);
	});
});

describe("limits", () => {
	test("there is none by default: not on messages, and not on replies in a row", async () => {
		for (let n = 0; n < RUNS_TOTAL + 10; n++) expect(acks(await deliver(envelope({ hops: n })))).toEqual(["recorded"]);
		expect(acks(await deliver(envelope({ hops: MOST_HOPS })))).toEqual(["recorded"]);
	});

	test("one the person set holds what is over it, says so, and lets it in once an hour has passed", async () => {
		setSystemTime(Date.now());
		limit = 2;
		for (let n = 0; n < 2; n++) expect(acks(await deliver(envelope()))).toEqual(["recorded"]);
		const third = envelope();
		expect(acks(await deliver(third))).toEqual(["held:limit"]);
		expect(inbound.pending()).toEqual([expect.objectContaining({ delivery: third.id, limited: true })]);
		setSystemTime(Date.now() + HOUR - 1);
		expect(acks(await deliver(third))).toEqual(["held:limit"]);
		setSystemTime(Date.now() + 1);
		expect(acks(await deliver(third))).toEqual(["recorded"]);
		expect(inbound.pending()).toEqual([]);
		expect(handed.at(-1)?.id).toBe(third.id);
	});

	test("a prompt lets in at once what a set limit holds", async () => {
		limit = 1;
		await deliver(envelope());
		const second = envelope();
		await deliver(second);
		await prompt(second);
		expect(handed.at(-1)?.id).toBe(second.id);
	});

	test("what follows an open question enters saying only that its sender had read it", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, FROM);
		expect(acks(await deliver(envelope({ reply_to: question })))).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
		expect(handed[0].body).toContain(`had read your message to \`${FROM}\` when it wrote this: whether this answers it is for you to judge`);
		// An answer asks nothing back.
		expect(read).toEqual([]);
	});

	test("a message its person released counts as one that had waited", async () => {
		const message = envelope();
		inbound.offer({ t: "offer", delivery: message.id, attempt: 1, kind: "message", sender: message.sender, to: message.to, hops: 0, age_s: 0, released: true });
		inbound.grant({ t: "grant", delivery: message.id, attempt: 1, envelope: message, age_s: 0, may_run: true });
		await quiet();
		expect(order).toEqual(["entering:wake", "hand"]);
		expect(read).toEqual([[message.id, true]]);
	});
});

describe("leaving and coming back", () => {
	test("what had not reached the agent goes back when the conversation is left", async () => {
		idle = false;
		inbound.toolStarted("call", "bash");
		await deliver(envelope());
		const from = sent.length;
		inbound.close();
		expect(acks(sent.slice(from))).toEqual(["released"]);
		expect(handed).toHaveLength(0);
	});

	test("a reconnect while omp has a message does not have it read twice", async () => {
		drops = true;
		const message = envelope();
		await deliver(message);
		const from = sent.length;
		inbound.reconcile([{ delivery: message.id, attempt: 1 }]);
		expect(acks(sent.slice(from))).toEqual(["queued"]);
		expect(handed).toHaveLength(1);
	});

	test("an answer nobody here waits for wakes the agent like any other message, and does not claim to be an answer", async () => {
		expect(acks(await deliver(envelope({ reply_to: Bun.randomUUIDv7() })))).toEqual(["recorded"]);
		expect(order).toEqual(["entering:wake", "hand"]);
		expect(handed[0].body).not.toContain("had read your message");
	});

	test("a second answer to a question that the first one closed meanwhile is not held", async () => {
		const question = Bun.randomUUIDv7();
		asked.set(question, FROM);
		const second = envelope({ reply_to: question });
		inbound.offer({ t: "offer", delivery: second.id, attempt: 1, kind: "message", sender: second.sender, to: second.to, reply_to: question, hops: 0, age_s: 0 });
		asked.delete(question);
		inbound.grant({ t: "grant", delivery: second.id, attempt: 1, envelope: second, age_s: 0, may_run: true });
		await quiet();
		expect(order).toEqual(["entering:wake", "hand"]);
	});

	test("a message that waited says how long ago it was sent, a fresh one does not", async () => {
		await deliver(envelope());
		expect(handed[0].body).not.toContain("Sent ");
		await prompt(old({ sent_at: Date.now() - 5 * 60 * MINUTE }));
		expect(handed[1].body).toContain("Sent 5 hours ago, and only read now: check what it says against how things are.");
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
		const body = `\u001b[31mred\u001b[0m\u202e line one\r\nline two ${"x".repeat(2000)}`;
		const frames = await deliver(news({ body }));
		// Fetched without a run, and given back to the relay for the next prompt.
		expect(frames.map(frame => (frame.t === "take" ? `take:${frame.run}` : frame.t === "ack" ? `${frame.state}:${frame.reason}` : frame.t))).toEqual(["take:false", "held:waiting"]);
		const [{ from, text }, ...more] = inbound.pending();
		expect([from, more]).toEqual([FROM, []]);
		expect(text).toStartWith("[31mred[0m line one line two ");
		expect(text).toMatch(/… \[shortened: \d+ more characters\]$/);
		expect(text).not.toMatch(/[\u001b\u202e\r\n]/);
		expect([handed.length, notices.length]).toEqual([0, 0]);
	});

	test("keeps its reason, and is drawn, when it comes back after the run it was fetched for", async () => {
		limit = 1;
		await deliver(envelope());
		const message = envelope();
		await deliver(message);
		const before = redrawn;
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: false });
		expect(redrawn).toBe(before + 1);
		expect(inbound.pending().map(one => one.limited)).toEqual([true]);
	});

	test("is drawn again when omp drops it after the prompt", async () => {
		const message = news();
		await deliver(message);
		drops = true;
		await prompt(message);
		const before = redrawn;
		setSystemTime(Date.now() + 10_000);
		await inbound.settle();
		expect([inbound.waiting, redrawn - before]).toEqual([1, 1]);
	});

	test("does not enter again when omp shows it only after it was taken for lost", async () => {
		const message = envelope();
		drops = true;
		await deliver(message);
		setSystemTime(Date.now() + 10_000);
		await inbound.settle();
		expect(inbound.waiting).toBe(1);
		recorded.add(message.id);
		expect(acks(await prompt())).toEqual(["recorded"]);
		expect([handed.length, inbound.waiting]).toEqual([1, 0]);
	});

	test("is no longer drawn as waiting once omp shows it after all", async () => {
		const message = envelope();
		drops = true;
		await deliver(message);
		setSystemTime(Date.now() + 10_000);
		await inbound.settle();
		const before = redrawn;
		recorded.add(message.id);
		await inbound.settle();
		expect([inbound.waiting, redrawn - before]).toEqual([0, 1]);
	});

	test("is no longer listed once it has entered the conversation", async () => {
		const message = news();
		await deliver(message);
		expect(inbound.pending()).toHaveLength(1);
		await prompt(message);
		expect(inbound.pending()).toEqual([]);
	});
});

describe("whether a message that was read had waited", () => {
	test("is said of one that came along with a prompt or is old, not of one that just came", async () => {
		const [fresh, stale, held] = [envelope(), old(), expired()];
		await deliver(fresh);
		await deliver(stale);
		await deliver(held);
		await prompt(held);
		expect(read).toEqual([
			[fresh.id, false],
			[stale.id, true],
			[held.id, true],
		]);
	});

	test("is said of one the relay had listed as waiting, however recent", async () => {
		const message = envelope();
		inbound.held(1, [{ delivery: message.id, from: FROM, age_s: 2, why: "rate" }]);
		await deliver(message);
		expect(read).toEqual([[message.id, true]]);
	});
});

describe("what a write may be said to follow", () => {
	const from = (late: boolean, change: Partial<Envelope> = {}) => {
		const message = envelope(change);
		owed.read(message, late);
		return message.id;
	};
	let owed: Owed;
	beforeEach(() => {
		owed = new Owed();
	});

	test("the one message read from there that did not wait", () => {
		const id = from(false);
		expect(owed.to(FROM)).toEqual({ project: "web-app", id, open: true });
		owed.wrote(FROM, owed.to(FROM));
		expect(owed.to(FROM)).toBeUndefined();
	});

	test("none of them when it waited, or when two were read", () => {
		from(true);
		expect(owed.to(FROM)).toMatchObject({ id: undefined, open: true });
		owed.clear();
		from(false);
		from(false);
		expect(owed.to(FROM)).toMatchObject({ id: undefined, open: true });
	});

	test("nothing from a run that is over, and what is read after it counts afresh", () => {
		from(false);
		owed.runEnded();
		expect(owed.to(FROM)).toEqual({ project: "web-app", open: false });
		const id = from(false);
		expect(owed.to(FROM)).toMatchObject({ id });
	});

	test("what was read while a write was on its way stays", () => {
		from(false);
		const was = owed.to(FROM);
		from(false);
		owed.wrote(FROM, was);
		expect(owed.to(FROM)).toMatchObject({ open: true });
	});
});

describe("held mail and the prompt that fetches it", () => {
	test("waits for the heartbeat after what it fetched, not for one that was still on its way", async () => {
		inbound.held(1);
		inbound.statusSent();
		const message = envelope();
		const typed = inbound.prompted(60_000);
		await quiet();
		expect(sent.at(-1)).toMatchObject({ t: "take_held" });
		// The answer to the earlier status.
		inbound.pong();
		await quiet();
		inbound.grant({ t: "grant", delivery: message.id, attempt: 2, envelope: message, age_s: 0, may_run: false });
		expect(handed).toHaveLength(0);
		inbound.pong();
		expect(await typed).toBe(1);
		expect(order).toEqual(["entering:prompt", "hand"]);
	});
});

describe("a progress note whose answer has been read", () => {
	const question = () => {
		const id = Bun.randomUUIDv7();
		asked.set(id, FROM);
		return id;
	};

	test("is not listed or shown any more, and is done with when the relay gives it again", async () => {
		const id = question();
		const note = news({ reply_to: id, sent_at: Date.now() - 1000 });
		await deliver(note);
		inbound.held(1, [{ delivery: note.id, from: FROM, age_s: 1, why: "other" }]);
		expect([inbound.pending().length, inbound.waiting]).toEqual([1, 1]);
		// Nobody waits for a note.
		expect(heldHere).toEqual([]);
		await deliver(envelope({ reply_to: id }));
		expect([inbound.pending(), inbound.waitingAtRelay(), inbound.waiting]).toEqual([[], [], 0]);
		const from = sent.length;
		await prompt(note);
		expect(acks(sent.slice(from))).toEqual(["recorded"]);
		expect(handed).toHaveLength(1);
	});

	test("is not shown when both come with one prompt", async () => {
		able = false;
		const note = news({ sent_at: Date.now() - 1000 });
		const answer = envelope();
		await deliver(note);
		await deliver(answer);
		await prompt(note, answer);
		expect(handed.map(one => one.id)).toEqual([answer.id]);
	});

	test("stays hidden though its answer is long forgotten", async () => {
		const id = question();
		const note = news({ reply_to: id, sent_at: Date.now() - 1000 });
		await deliver(note);
		await deliver(envelope({ reply_to: id }));
		// More than are remembered, read since.
		await prompt(...Array.from({ length: 33 }, () => envelope()));
		const before = handed.length;
		await prompt(note);
		expect(handed).toHaveLength(before);
	});

	test("is not counted or shown after a restart, whether its answer was read before that or after", async () => {
		for (const before of [true, false]) {
			const note = news({ sent_at: Date.now() - 1000 });
			const answer = envelope();
			await deliver(note);
			if (before) await deliver(answer);
			restart();
			listed(note);
			expect(inbound.waiting).toBe(before ? 0 : 1);
			if (!before) await deliver(answer);
			expect([inbound.waiting, inbound.waitingAtRelay()]).toEqual([0, []]);
			// This one has read neither.
			restart();
			listed(note);
			expect(inbound.waiting).toBe(0);
			expect(acks(await prompt(note))).toEqual(["recorded"]);
			expect(handed.at(-1)?.id).toBe(answer.id);
		}
	});

	test("is taken when it is offered again, as after a release in the console: only then does a relay believe that it is done with", async () => {
		const note = news({ sent_at: Date.now() - 1000 });
		await deliver(note);
		await deliver(envelope());
		expect(await deliver(note)).toMatchObject([
			{ t: "take", run: false },
			{ t: "ack", state: "recorded" },
		]);
		expect(handed).toHaveLength(1);
	});

	test("comes with the next prompt after a restart when nothing has overtaken it, and its text is not kept meanwhile", async () => {
		const note = news({ body: "the port is 6123" });
		await deliver(note);
		expect(readFileSync(join(dir, "journal", note.id), "utf8")).not.toContain("6123");
		// Neither what another agent wrote nor what was written before it.
		await deliver(envelope({ from: "alice@desktop.9" }));
		await deliver(envelope({ sent_at: note.sent_at - 5000 }));
		restart();
		// The relay never heard that it was left there, and the omp that did so is still running.
		const file = join(dir, "journal", note.id);
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: process.ppid, started: processStart(process.ppid) }));
		inbound.reconcile([{ delivery: note.id, attempt: 1 }]);
		expect(acks(sent.slice(-1))).toEqual(["released"]);
		listed(note);
		expect(inbound.waiting).toBe(1);
		expect(acks(await prompt(note))).toEqual(["recorded"]);
		expect(handed.at(-1)?.id).toBe(note.id);
	});

	test("stays when what was read followed another message", async () => {
		const note = news({ reply_to: question(), sent_at: Date.now() - 1000 });
		await deliver(note);
		await deliver(envelope({ reply_to: question() }));
		expect(inbound.pending()).toHaveLength(1);
	});
});

describe("what waits at the relay", () => {
	test("is not listed any more once the relay, listing all that waits, does not have it", async () => {
		const [first, second] = [news(), news()];
		await deliver(first);
		await deliver(second);
		const item = (message: Envelope) => ({ delivery: message.id, from: FROM, age_s: 1, why: "other" as const });
		// More wait than are listed, so nothing is known of the rest.
		inbound.held(2, [item(first)]);
		expect(inbound.pending()).toHaveLength(2);
		inbound.held(1, [item(second)]);
		expect(inbound.pending().map(one => one.delivery)).toEqual([second.id]);
		inbound.held(0);
		expect(inbound.pending()).toEqual([]);
	});
	test("is as old as it is now, not as when the relay said it", () => {
		const item = { delivery: Bun.randomUUIDv7(), from: FROM, age_s: 60, why: "replies" as const };
		inbound.held(1, [item]);
		setSystemTime(Date.now() + 30_000);
		expect(inbound.waitingAtRelay()).toEqual([{ ...item, age_s: 90 }]);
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
