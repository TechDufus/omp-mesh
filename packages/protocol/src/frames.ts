import { MAX_BODY_BYTES, MAX_FRAME_BYTES } from "./limits";
import { isBranch, isMemberName, isName, isUuid, parseAddress } from "./names";
import { parseRepo } from "./remotes";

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
const body = text("body", value => value.length > 0 && Buffer.byteLength(value) <= MAX_BODY_BYTES);
const time = int(0, Number.MAX_SAFE_INTEGER);
const attempt = int(1, 1_000_000);

const kind = oneOf("message", "progress");
const agentState = oneOf("idle", "busy");
/** `away`: the connection is lost and may still come back within its grace period. */
const peerState = oneOf("idle", "busy", "away");
const issue = object({ repo, number: int(1, 1_000_000_000) });

const sendEnvelope = {
	id: uuid,
	kind,
	from: conversation,
	to: address,
	project: name,
	body,
	reply_to: optional(uuid),
	hops: int(0, 1000),
	sent_at: time,
	sig: signature,
};
const signed = object(sendEnvelope);
/** Who sent a message, stamped by the relay from the connection. `project` is where the sender works. */
const sender = object({ member, address: conversation, device: uuid, project: name, on_project: bool });
const envelope = object({ ...sendEnvelope, sender, accepted_at: time, expires_at: time });

/** `held` always means that nothing happens until the recipient types. */
const deliveryState = oneOf("pending", "offered", "held", "granted", "unsure", "recorded", "answered", "refused", "expired", "unconfirmed", "unknown");
const reason = oneOf("not_member", "untrusted", "own_devices_only", "held_conversation", "limit", "waiting", "restored", "revoked", "unsupported");
/**
 * `held`: it waits for the person, at the relay; after a grant the plugin forgets its copy and gets it again with
 * `take_held`. `side_answered`: a side turn answered it but the text has not entered a conversation yet; the grant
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
});
const peer = object({
	member,
	/** Empty for someone on the project who is not there now. */
	conversations: list(peerConversation, 64),
});
const cert = object({ by: key, sig: signature });
const vouch = object({ code: uuid, mac: key });
const device = object({
	id: uuid,
	name,
	key,
	/** Statements by other devices of the same person that this key is theirs (`["device", …]`). */
	certs: list(cert, 64),
	/** Set until the device that made the code has checked it. */
	vouch: optional(vouch),
});
const catalogProject = object({ name, remotes: list(repo, 256) });
const catalog = object({ version: int(0, Number.MAX_SAFE_INTEGER), projects: list(catalogProject, 512) });
const outcome = oneOf("read", "answered", "refused", "unknown");
const openDelivery = object({ delivery: uuid, attempt });
const landedItem = object({ delivery: uuid, from: conversation, by: conversation, sent_ago_s: int(0, 1_000_000_000), outcome });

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
	hello: object({ device: uuid, instance: uuid, agent_key: key, projects: list(name, 64), opened: bool, sig: signature }),
	send: object({ envelope: signed }),
	query: object({ ids: list(uuid, 100) }),
	take: object({ delivery: uuid, attempt, run: bool }),
	take_held: object({ max_bytes: int(1, 1024 * 1024) }),
	ack: object({ delivery: uuid, attempt, state: ackState, reason: optional(reason) }),
	status: object({ state: agentState, branch: optional(text("branch", isBranch)), issue: optional(issue), typed_ago_s: optional(int(0, 1_000_000_000)) }),
	projects: object({ names: list(name, 64) }),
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
	welcome: object({ address: conversation, member, joined: list(name, 64), visiting: list(name, 64), open: list(openDelivery, 256), epoch: uuid, vouched: bool }),
	devices: object({ devices: list(device, 64) }),
	presence: object({ project: name, peers: list(peer, 256) }),
	accepted: object({ id: uuid, state: deliveryState }),
	error: object({ id: optional(uuid), code: errorCode, retry_after_ms: optional(int(0, 1_000_000_000)), proto: optional(int(1, 1000)) }),
	/** How many messages wait at the relay for this person to type: sent on connecting and when it changes. */
	waiting: object({ count: int(0, 1_000_000) }),
	receipt: object({ id: uuid, state: deliveryState, reason: optional(reason) }),
	offer: object({ delivery: uuid, attempt, kind, sender, to: address, reply_to: optional(uuid), hops: int(0, 1000), age_s: int(0, 1_000_000_000) }),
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
export type MeshDevice = RelayFrameOf<"devices">["devices"][number];
export type Issue = NonNullable<ClientFrameOf<"status">["issue"]>;
export type Catalog = Result<typeof catalog>;

/** Every shape and fixed list on the wire, for `docs/protocol.md`: its test holds the page to these. */
export const WIRE = {
	clientFrames,
	relayFrames,
	shapes: { signed, envelope, sender, open: openDelivery, device, cert, vouch, peer, conversation: peerConversation, issue, item: landedItem, catalog, project: catalogProject },
	values: { kind, "agent state": agentState, "conversation state": peerState, "delivery state": deliveryState, "ack state": ackState, reason, outcome },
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
export const parseClientFrame = (data: string): ClientFrame => parse(clientFrames, data) as ClientFrame;
export const parseRelayFrame = (data: string): RelayFrame => parse(relayFrames, data) as RelayFrame;

export function parseCatalog(payload: string): Catalog {
	try {
		return catalog(JSON.parse(payload));
	} catch {
		throw new BadFrame("catalog");
	}
}
