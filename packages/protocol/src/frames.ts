import { MAX_BODY_BYTES, MAX_FRAME_BYTES } from "./limits";
import { isBranch, isMemberName, isName, isUuid, parseAddress } from "./names";
import { parseRepo } from "./remotes";

/** Checks one value and returns it with only the fields it knows, or throws {@link BadFrame}. */
type Check<T> = (value: unknown) => T;
type Shape = Record<string, Check<unknown>>;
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

function oneOf<const T extends string>(...allowed: T[]): Check<T> {
	return value => {
		const found = allowed.find(item => item === value);
		if (found === undefined) throw new BadFrame(`one of ${allowed.join(", ")}`);
		return found;
	};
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

function object<S extends Shape>(shape: S): Check<Checked<S>> {
	const fields = Object.entries(shape);
	return value => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BadFrame("object");
		// The mapped type is what the loop builds, which the compiler cannot follow.
		return Object.fromEntries(fields.map(([key, check]) => [key, check(Reflect.get(value, key))])) as Checked<S>;
	};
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
/** Who sent a message, stamped by the relay from the connection. `project` is where the sender works. */
const sender = object({ member, address: conversation, device: uuid, project: name, on_project: bool });
const envelope = object({ ...sendEnvelope, sender, accepted_at: time, expires_at: time });

const deliveryState = oneOf("pending", "offered", "held", "granted", "unsure", "recorded", "answered", "refused", "expired", "unconfirmed", "unknown");
const reason = oneOf("not_member", "untrusted", "own_devices_only", "held_conversation", "limit", "waiting", "restored", "revoked", "unsupported");
const errorCode = oneOf("bad_frame", "unauthorized", "forbidden", "not_found", "too_large", "id_conflict", "rate_limited", "unavailable", "unsupported");

const peer = object({
	member,
	/** Empty for someone on the project who is not there now. */
	conversations: list(object({ address: conversation, state: agentState, branch: optional(text("branch", isBranch)), issue: optional(issue) }), 64),
});
const device = object({
	id: uuid,
	name,
	key,
	/** Statements by other devices of the same person that this key is theirs (`["device", …]`). */
	certs: list(object({ by: key, sig: signature }), 64),
	/** Set until the device that made the code has checked it. */
	vouch: optional(object({ code: uuid, mac: key })),
});
const catalog = object({ version: int(0, Number.MAX_SAFE_INTEGER), projects: list(object({ name, remotes: list(repo, 256) }), 512) });

const clientFrames = {
	hi: object({ proto: int(1, 1000), nonce: key, code: optional(uuid) }),
	enroll: object({
		code: uuid,
		secret: key,
		key,
		name,
		vouch: optional(key),
		sig: signature,
	}),
	catalog_get: object({ device: uuid, sig: signature }),
	hello: object({ device: uuid, instance: uuid, agent_key: key, projects: list(name, 64), opened: bool, sig: signature }),
	send: object({ envelope: object(sendEnvelope) }),
	query: object({ ids: list(uuid, 100) }),
	take: object({ delivery: uuid, attempt, run: bool }),
	take_held: object({ max_bytes: int(1, 1024 * 1024) }),
	ack: object({ delivery: uuid, attempt, state: oneOf("held", "recorded", "answered", "released", "queued", "refused"), reason: optional(reason) }),
	status: object({ state: agentState, branch: optional(text("branch", isBranch)), issue: optional(issue), typed_ago_s: optional(int(0, 1_000_000_000)) }),
	projects: object({ names: list(name, 64) }),
	invite: object({}),
	certify: object({ about: key, sig: signature }),
	retire: object({}),
	bye: object({}),
};

const relayFrames = {
	challenge: object({ relay_key: key, nonce: key, owners: list(owner, 256), sig: signature }),
	enrolled: object({ device: uuid, member, name }),
	catalog: object({ payload: text("catalog", value => value.length <= MAX_FRAME_BYTES), sig: signature }),
	welcome: object({ address: conversation, member, joined: list(name, 64), visiting: list(name, 64), open: list(object({ delivery: uuid, attempt }), 256), epoch: uuid }),
	devices: object({ devices: list(device, 64) }),
	presence: object({ project: name, peers: list(peer, 256) }),
	accepted: object({ id: uuid, state: deliveryState }),
	error: object({ id: optional(uuid), code: errorCode }),
	receipt: object({ id: uuid, state: deliveryState, reason: optional(reason) }),
	offer: object({ delivery: uuid, attempt, kind, sender, to: address, reply_to: optional(uuid), hops: int(0, 1000), age_s: int(0, 1_000_000_000) }),
	grant: object({ delivery: uuid, attempt, envelope, age_s: int(0, 1_000_000_000), may_run: bool }),
	gone: object({ delivery: uuid }),
	/** What was sent to this person in the last day, and which of their conversations took it: how a stolen key shows. */
	landed: object({ items: list(object({ delivery: uuid, from: conversation, by: conversation, sent_ago_s: int(0, 1_000_000_000) }), 20) }),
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
export type MeshDevice = RelayFrameOf<"devices">["devices"][number];
export type Issue = NonNullable<ClientFrameOf<"status">["issue"]>;
export type Catalog = Result<typeof catalog>;

/** Close codes of the relay. The plugin does not retry `revoked` and `version`, and `replaced` only once a person types. */
export const CLOSE = { restart: 1012, bad: 4000, unauthorized: 4001, revoked: 4003, slow: 4008, replaced: 4009, version: 4010 } as const;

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
