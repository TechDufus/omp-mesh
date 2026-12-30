import { MAX_BODY_BYTES, MAX_FRAME_BYTES, MAX_WAITING_ITEMS, MAX_WORK, MAX_WORK_PATHS, MOST_HOPS } from "./limits";
import { isSealingKey } from "./mail";
import { isBranch, isGithubLogin, isMemberName, isName, isProfileName, isRepoPath, isUuid, parseAddress } from "./names";
import { parseRepo } from "./remotes";
import { AGENT_KINDS, TOOL_KINDS } from "./usage";

/** Checks one value and returns it with only the fields it knows, or throws {@link BadFrame}. */
type Check<T> = (value: unknown) => T;
type Shape = Record<string, Check<unknown>>;
/** A check that can still say what it checks for, which {@link WIRE} hands to the protocol page's test. */
type ObjectCheck<S extends Shape> = Check<Checked<S>> & { readonly shape: S };
type OneOf<T extends string> = Check<T> & { readonly values: readonly T[] };
type Result<C> = C extends Check<infer T> ? T : never;
type Checked<S extends Shape> = { [K in keyof S as undefined extends Result<S[K]> ? never : K]: Result<S[K]> } & {
	[K in keyof S as undefined extends Result<S[K]> ? K : never]?: Result<S[K]>;
};

export class BadFrame extends Error {}

function text(what: string, ok: (value: string) => boolean): Check<string> {
	return value => {
		if (typeof value !== "string" || !ok(value)) throw new BadFrame(what);
		return value;
	};
}

function int(min: number, max: number): Check<number> {
	return value => {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new BadFrame("number");
		return value;
	};
}

function oneOf<const T extends string>(...allowed: T[]): OneOf<T> {
	const check = (value: unknown): T => {
		const found = allowed.find(item => item === value);
		if (found === undefined) throw new BadFrame(`one of ${allowed.join(", ")}`);
		return found;
	};
	return Object.assign(check, { values: allowed });
}

function optional<T>(check: Check<T>): Check<T | undefined> {
	return value => (value === undefined || value === null ? undefined : check(value));
}

function list<T>(check: Check<T>, max: number): Check<T[]> {
	return value => {
		if (!Array.isArray(value) || value.length > max) throw new BadFrame("list");
		return value.map(check);
	};
}

function object<S extends Shape>(shape: S): ObjectCheck<S> {
	const fields = Object.entries(shape);
	const check = (value: unknown): Checked<S> => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BadFrame("object");
		// The mapped type is what the loop builds, which the compiler cannot follow.
		return Object.fromEntries(fields.map(([key, check]) => [key, check(Reflect.get(value, key))])) as Checked<S>;
	};
	return Object.assign(check, { shape });
}

const bool: Check<boolean> = value => {
	if (typeof value !== "boolean") throw new BadFrame("boolean");
	return value;
};

const unavailable: Check<true> = value => {
	if (value !== true) throw new BadFrame("unavailable");
	return value;
};

const uuid = text("uuid", isUuid);
const name = text("name", isName);
const member = text("member", isMemberName);
const address = text("address", value => parseAddress(value) !== undefined);
const conversation = text("conversation", value => parseAddress(value)?.kind === "conversation");
const repo = text("repository", value => parseRepo(value) === value);
const owner = text("owner", value => parseRepo(`${value}/x`) === `${value}/x`);
/** 32 bytes: a key, a nonce, a secret, a hash. */
const key = text("key", value => /^[A-Za-z0-9_-]{43}$/.test(value));
const signature = text("signature", value => /^[A-Za-z0-9_-]{86}$/.test(value));
/** Half of a surrogate pair is stored as another character, and the signature would no longer match. */
const body = text("body", value => value.length > 0 && value.isWellFormed() && Buffer.byteLength(value) <= MAX_BODY_BYTES);
const time = int(0, Number.MAX_SAFE_INTEGER);
const attempt = int(1, 1_000_000);

const kind = oneOf("message", "progress");
const agentState = oneOf("idle", "busy");
/** `away`: the connection is lost and may still come back within its grace period. */
const peerState = oneOf("idle", "busy", "away");
const issue = object({ repo, number: int(1, 1_000_000_000) });
/**
 * Something a conversation works on in one repository: an issue, or files and folders. `claimed`: its agent said that it
 * will; otherwise the files it has changed.
 */
const workItem = object({
	repo,
	claimed: bool,
	since_s: int(0, 1_000_000_000),
	issue: optional(int(1, 1_000_000_000)),
	paths: list(text("path", isRepoPath), MAX_WORK_PATHS),
});

const sendEnvelope = {
	id: uuid,
	kind,
	from: conversation,
	to: address,
	project: name,
	body,
	reply_to: optional(uuid),
	hops: int(0, MOST_HOPS),
	sent_at: time,
	sig: signature,
};
const signed = object(sendEnvelope);
/** Who sent a message, stamped by the relay from the connection. `project` is where the sender works. */
const sender = object({ member, address: conversation, device: uuid, project: name, on_project: bool });
const envelope = object({ ...sendEnvelope, sender, accepted_at: time, expires_at: time });

/** `held` means that nothing happens until the recipient types, or, between one person's own machines, until a limit set there has room. */
const deliveryState = oneOf("pending", "offered", "held", "granted", "unsure", "recorded", "answered", "refused", "expired", "unconfirmed", "unknown");
const reason = oneOf("not_member", "untrusted", "own_devices_only", "held_conversation", "limit", "waiting", "restored", "revoked", "unsupported");
/**
 * `held`: it waits at the relay, for the person or for room in a rate; after a grant the plugin forgets its copy and gets
 * it again with `take_held` or a new offer. `side_answered`: a side turn answered it but the text has not entered a conversation yet; the grant
 * stays open, and `recorded` once it has entered ends it as `answered`.
 */
const ackState = oneOf("held", "recorded", "answered", "side_answered", "released", "queued", "refused");
const errorCode = oneOf(
	"bad_frame",
	"unauthorized",
	"forbidden",
	"not_found",
	/** The body itself is over {@link MAX_BODY_BYTES}. */
	"too_large",
	/** The body is within its limit but, as JSON, does not fit a frame ({@link fitsFrame}). */
	"frame_too_large",
	"id_conflict",
	/** Too many in a short time; `retry_after_ms` says when to try again. */
	"rate_limited",
	/** Too much of this person's mail is still under way; it clears as it is read or expires. */
	"too_many_open",
	/** An `anyone@` question of this conversation is still unanswered. */
	"question_open",
	/** The sender's clock is more than `CLOCK_SKEW_MS` off. */
	"clock",
	"unavailable",
	/** The relay speaks another version (`proto` says which), or does not know this kind of message. */
	"unsupported",
	/** This device was removed. */
	"removed",
	/** A join code was used a second time, so the device that first joined with it was removed. */
	"code_reused",
	/** No device of this person has vouched for this one yet (`welcome.vouched`). */
	"unvouched",
	/** An admin suspended this person. Their machines stay known and are let back in when that is lifted. */
	"suspended",
);

const peerConversation = object({
	address: conversation,
	state: peerState,
	branch: optional(text("branch", isBranch)),
	issue: optional(issue),
	/** Seconds since its person last typed there; absent when they have not. */
	typed_ago_s: optional(int(0, 1_000_000_000)),
	/** What it works on, and for how long it has been idle: only in what the same person's conversations are sent. */
	work: optional(list(workItem, MAX_WORK)),
	idle_s: optional(int(0, 1_000_000_000)),
	/** Eligible for sealed mail on this project. Not proof of identity. */
	mail: optional(bool),
});
const github = object({ login: text("GitHub login", isGithubLogin), name: optional(text("display name", isProfileName)) });
const peer = object({
	member,
	github: optional(github),
	/** Empty for someone on the project who is not there now. */
	conversations: list(peerConversation, 64),
});
const cert = object({ by: key, sig: signature });
const vouch = object({ code: uuid, mac: key });
const deviceFields = {
	id: uuid,
	name,
	key,
	/** Statements by other devices of the same person that this key is theirs (`["device", …]`). */
	certs: list(cert, 64),
};
const mail = object({ encryption_key: text("encryption_key", isSealingKey), sig: signature });
const mailDevice = object({ ...deviceFields, ...mail.shape });
const device = object({
	...deviceFields,
	/** Set until the device that made the code has checked it. */
	vouch: optional(vouch),
});
const catalogProject = object({ name, remotes: list(repo, 256) });
const catalog = object({ version: int(0, Number.MAX_SAFE_INTEGER), projects: list(catalogProject, 512) });

/** How the relay keeps numbers: per person, or only as sums of groups. */
const usageMode = oneOf("people", "groups");
const toolKind = oneOf(...TOOL_KINDS);
const agentKind = oneOf(...AGENT_KINDS);
const system = oneOf("linux", "darwin", "windows", "other");
/** omp's or the plugin's version, and nothing that could be a name. */
const version = text("version", value => /^\d{1,4}(\.\d{1,4}){1,3}(-[a-z]{1,8}\.?\d{0,4})?$/.test(value));
/** `provider/model` by omp's public catalog, else `other`; the characters its ids use. */
const model = text("model", value => /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value));
const count = int(0, 1_000_000_000_000);
const toolCount = object({ kind: toolKind, n: count });
const agentCount = object({ kind: agentKind, n: count });
const modelUsage = object({
	model,
	/** Of a run a message started. */
	caused: bool,
	calls: count,
	input: count,
	output: count,
	cache_read: count,
	cache_write: count,
	/** At list price, in millionths of a dollar. */
	cost_microusd: count,
	/** Calls of these that have no price. */
	unpriced: count,
});
const outcome = oneOf("read", "answered", "refused", "unknown");
const openDelivery = object({ delivery: uuid, attempt });
/**
 * Which rule holds a waiting message. `replies`: too many in a row without a person. `rate`: it goes in by itself once
 * there is room. `other`: anything else, which waits for the person.
 */
const waitWhy = oneOf("rate", "replies", "other");
const waitingItem = object({ delivery: uuid, from: conversation, age_s: int(0, 1_000_000_000), why: waitWhy });
const landedItem = object({ delivery: uuid, from: conversation, by: conversation, sent_ago_s: int(0, 1_000_000_000), outcome });
const inboxItem = object({ delivery: uuid, from: conversation, project: name, sent_at: time, expired: bool });
const allowance = object({ member, project: name });
const policy = { own: oneOf("queue", "automatic"), others: oneOf("queue", "automatic", "ask") };
const action = oneOf("accept", "allow", "dismiss");
const decisionResult = oneOf("ok", "unavailable", "busy", "expired");

const clientFrames = {
	hi: object({ proto: int(1, 1000), nonce: key, code: optional(uuid) }),
	enroll: object({
		code: uuid,
		secret: key,
		key,
		/** Not one of the words omp gives a meaning of its own. */
		name: member,
		vouch: optional(key),
		sig: signature,
	}),
	catalog_get: object({ device: uuid, sig: signature }),
	/** A device removes itself. Needs no conversation: a short connection, like `catalog_get`. */
	leave: object({ device: uuid, sig: signature }),
	hello: object({ device: uuid, instance: uuid, agent_key: key, projects: list(name, 64), opened: bool, sig: signature, mail: optional(mail), mail_projects: optional(list(name, 64)), inbox: optional(bool) }),
	inbox: object({ offset: count, request: uuid }),
	preview: object({ delivery: uuid, request: uuid }),
	decide: object({ delivery: uuid, action, request: uuid }),
	revoke: object({ ...allowance.shape, request: uuid }),
	policy: object({ ...policy, request: uuid }),
	/** `auto`: written without the person having typed since the message it answers arrived. */
	send: object({ envelope: signed, auto: optional(bool) }),
	query: object({ ids: list(uuid, 100) }),
	take: object({ delivery: uuid, attempt, run: bool }),
	take_held: object({ max_bytes: int(1, 1024 * 1024) }),
	ack: object({ delivery: uuid, attempt, state: ackState, reason: optional(reason) }),
	/** `private`: the conversation read something private and is held; nothing of it is counted. */
	status: object({ state: agentState, branch: optional(text("branch", isBranch)), issue: optional(issue), typed_ago_s: optional(int(0, 1_000_000_000)), private: optional(bool), work: optional(list(workItem, MAX_WORK)) }),
	/**
	 * Numbers one omp process added up, never text. Batches are numbered from 1 per `instance`, sent one at a time and
	 * repeated unchanged, but for `age_s`, until `usage_ok`. One batch covers at most one clock hour.
	 */
	usage: object({
		instance: uuid,
		seq: int(1, 1_000_000_000),
		/** Seconds since the first thing counted in it; the relay says from this which day it was. */
		age_s: int(0, 1_000_000_000),
		/** The projects its conversation served; the first one the person is on counts it in sums. */
		projects: list(name, 64),
		omp: optional(version),
		plugin: optional(version),
		system: optional(system),
		/** Prompts received, commands left out. */
		prompts: count,
		/** Main-agent runs that ended with no continuation. */
		runs: count,
		/** Seconds a run of the main agent was open. */
		run_s: count,
		/** Runs a message started. */
		started: count,
		/** Runs a message joined. */
		joined: count,
		/** Sends stopped because they held a secret. */
		secrets: count,
		/** Tool calls the plugin's gate refused. */
		gated: count,
		tools: list(toolCount, 32),
		agents: list(agentCount, 16),
		models: list(modelUsage, 96),
	}),
	projects: object({ names: list(name, 64), mail_projects: optional(list(name, 64)) }),
	invite: object({}),
	certify: object({ about: key, sig: signature }),
	retire: object({}),
	bye: object({}),
};

const relayFrames = {
	/** `member` is who the open code of `hi` joins, so that the person is asked with the name. */
	challenge: object({ relay_key: key, nonce: key, owners: list(owner, 256), member: optional(member), sig: signature }),
	/** `others` counts the member's other active devices. */
	enrolled: object({ device: uuid, member, name, others: int(0, 1000) }),
	left: object({}),
	catalog: object({ payload: text("catalog", value => value.length <= MAX_FRAME_BYTES), sig: signature }),
	/**
	 * `vouched` is false while the person has other devices and none has vouched for this one: it gets no mail, nobody's
	 * presence and no `landed`, and cannot send. A new `welcome` says when that is over.
	 */
	/** `usage`: the relay wants numbers, and keeps them this way. Absent: send none. `relay_update`: newer release known to the relay, sent to owners only. */
	welcome: object({ address: conversation, member, joined: list(name, 64), visiting: list(name, 64), open: list(openDelivery, 256), epoch: uuid, vouched: bool, usage: optional(usageMode), relay_update: optional(version), inbox: optional(bool) }),
	/** Without a request, only the count and this device's policy; no message or allowance details. */
	inbox: object({ request: optional(uuid), count, items: list(inboxItem, 50), allowances: list(allowance, 50), more_allowances: bool, ...policy }),
	preview: object({ request: uuid, envelope }),
	decision: object({ request: uuid, result: decisionResult }),
	/** The batch is counted, now or before, or is too old to be: forget it. */
	usage_ok: object({ instance: uuid, seq: int(1, 1_000_000_000) }),
	devices: object({ devices: list(device, 64) }),
	mail_directory: object({ project: name, member, revision: int(1, Number.MAX_SAFE_INTEGER), devices: list(mailDevice, 64), unavailable: optional(unavailable) }),
	presence: object({ project: name, peers: list(peer, 256) }),
	accepted: object({ id: uuid, state: deliveryState }),
	error: object({ id: optional(uuid), code: errorCode, retry_after_ms: optional(int(0, 1_000_000_000)), proto: optional(int(1, 1000)) }),
	/**
	 * The messages that wait at the relay and that a prompt in this conversation would bring in: sent on connecting and
	 * when they change. `items` are the oldest of them.
	 */
	waiting: object({ count: int(0, 1_000_000), items: optional(list(waitingItem, MAX_WAITING_ITEMS)) }),
	/** `why` comes with `held`. `timeout` marks a definite expiry before a project wake. */
	receipt: object({ id: uuid, state: deliveryState, reason: optional(reason), why: optional(waitWhy), timeout: optional(bool) }),
	/** `released`: past the reply limit. `accepted`: this attempt only. `allowed`: standing allowance in Ask once. */
	offer: object({ delivery: uuid, attempt, kind, sender, to: address, reply_to: optional(uuid), hops: int(0, MOST_HOPS), age_s: int(0, 1_000_000_000), released: optional(bool), accepted: optional(bool), allowed: optional(bool) }),
	grant: object({ delivery: uuid, attempt, envelope, age_s: int(0, 1_000_000_000), may_run: bool }),
	gone: object({ delivery: uuid }),
	/** What was sent to this person in the last day, and which of their conversations took it: how a stolen key shows. */
	landed: object({ items: list(landedItem, 20) }),
	code: object({ id: uuid, secret: key }),
	drain: object({ retry_after_ms: int(0, 600_000) }),
	pong: object({}),
};

type Frames<S extends Record<string, Check<object>>> = { [K in keyof S]: { t: K } & Result<S[K]> }[keyof S];

export type ClientFrame = Frames<typeof clientFrames>;
export type RelayFrame = Frames<typeof relayFrames>;
export type ClientFrameOf<T extends ClientFrame["t"]> = Extract<ClientFrame, { t: T }>;
export type RelayFrameOf<T extends RelayFrame["t"]> = Extract<RelayFrame, { t: T }>;

export type SendEnvelope = ClientFrameOf<"send">["envelope"];
export type Envelope = RelayFrameOf<"grant">["envelope"];
export type Sender = Envelope["sender"];
export type DeliveryState = RelayFrameOf<"receipt">["state"];
export type Reason = NonNullable<RelayFrameOf<"receipt">["reason"]>;
export type ErrorCode = RelayFrameOf<"error">["code"];
export type Peer = RelayFrameOf<"presence">["peers"][number];
export type Outcome = RelayFrameOf<"landed">["items"][number]["outcome"];
export type WaitingItem = NonNullable<RelayFrameOf<"waiting">["items"]>[number];
export type WaitWhy = WaitingItem["why"];
export type WorkItem = NonNullable<ClientFrameOf<"status">["work"]>[number];
export type MeshDevice = RelayFrameOf<"devices">["devices"][number];
export type MailDevice = RelayFrameOf<"mail_directory">["devices"][number];
export type Issue = NonNullable<ClientFrameOf<"status">["issue"]>;
export type Catalog = Result<typeof catalog>;
export type UsageBatch = ClientFrameOf<"usage">;
export type ModelUsage = UsageBatch["models"][number];
export type UsageMode = NonNullable<RelayFrameOf<"welcome">["usage"]>;

/** Every shape and fixed list on the wire, for `docs/protocol.md`: its test holds the page to these. */
export const WIRE = {
	clientFrames,
	relayFrames,
	shapes: { signed, envelope, sender, open: openDelivery, device, mail, "mail device": mailDevice, cert, vouch, peer, github, conversation: peerConversation, issue, work: workItem, item: landedItem, "waiting item": waitingItem, "inbox item": inboxItem, allowance, catalog, project: catalogProject, tool: toolCount, agent: agentCount, model: modelUsage },
	values: { kind, "agent state": agentState, "conversation state": peerState, "delivery state": deliveryState, "ack state": ackState, reason, why: waitWhy, outcome, ...policy, action, result: decisionResult, "usage mode": usageMode, "tool kind": toolKind, "agent kind": agentKind, system },
	errorCodes: errorCode.values,
};

/**
 * Close codes of the relay; `oversize` is the WebSocket layer's own. The plugin does not retry `unauthorized`,
 * `revoked` and `version`, and `replaced` only once a person types; `suspended` it retries like a lost connection.
 */
export const CLOSE = { done: 1000, oversize: 1009, failed: 1011, restart: 1012, bad: 4000, unauthorized: 4001, revoked: 4003, slow: 4008, replaced: 4009, version: 4010, suspended: 4011 } as const;

function parse(frames: Record<string, Check<object>>, data: string): { t: string } {
	if (Buffer.byteLength(data) > MAX_FRAME_BYTES) throw new BadFrame("size");
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		throw new BadFrame("json");
	}
	const t = typeof value === "object" && value !== null ? Reflect.get(value, "t") : undefined;
	if (typeof t !== "string" || !Object.hasOwn(frames, t)) throw new BadFrame("unknown frame");
	return { t, ...frames[t](value) };
}

/** The longest sender stamp the relay can add: `member@device.n` with the longest names and number. */
const WIDEST_NAME = "x".repeat(24);
const WIDEST_SENDER: Sender = {
	member: WIDEST_NAME,
	address: `${WIDEST_NAME}@${WIDEST_NAME}.999999999`,
	device: "00000000-0000-0000-0000-000000000000",
	project: WIDEST_NAME,
	on_project: false,
};
const NO_SIGNATURE = "x".repeat(86);

/**
 * Whether a message fits one frame both ways. The recipient gets it in a `grant`, which is larger than the `send`
 * that carried it, and JSON can double a body or worse. The plugin asks before sending and the relay before storing,
 * with the same answer, because the relay's stamp is counted at its longest.
 */
export function fitsFrame(envelope: Omit<SendEnvelope, "sig">): boolean {
	const grant: RelayFrameOf<"grant"> = {
		t: "grant",
		delivery: envelope.id,
		attempt: 1_000_000,
		envelope: { ...envelope, sig: NO_SIGNATURE, sender: WIDEST_SENDER, accepted_at: Number.MAX_SAFE_INTEGER, expires_at: Number.MAX_SAFE_INTEGER },
		age_s: 1_000_000_000,
		may_run: false,
	};
	return Buffer.byteLength(JSON.stringify(grant)) <= MAX_FRAME_BYTES;
}

// `parse` returns the shape its table entry built for `t`, which is what the union says.
export function parseClientFrame(data: string): ClientFrame {
	const frame = parse(clientFrames, data) as ClientFrame;
	if (frame.t === "hello" || frame.t === "projects") {
		const projects = frame.t === "hello" ? frame.projects : frame.names;
		if (frame.mail_projects?.some(project => !projects.includes(project))) throw new BadFrame("mail_projects");
	}
	return frame;
}

export function parseRelayFrame(data: string): RelayFrame {
	const frame = parse(relayFrames, data) as RelayFrame;
	if (frame.t === "mail_directory" && frame.unavailable && frame.devices.length) throw new BadFrame("unavailable");
	if (frame.t === "inbox" && !frame.request && (frame.items.length || frame.allowances.length)) throw new BadFrame("inbox summary");
	if (frame.t === "receipt" && frame.timeout && frame.state !== "expired") throw new BadFrame("timeout");
	return frame;
}

export function parseCatalog(payload: string): Catalog {
	try {
		return catalog(JSON.parse(payload));
	} catch {
		throw new BadFrame("catalog");
	}
}
