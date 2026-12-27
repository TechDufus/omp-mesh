import { createPublicKey } from "node:crypto";
import { MAX_BODY_BYTES, PEER_MAIL_PREFIX, PEER_MAIL_V2_PREFIX } from "./limits";
import { isUuid } from "./names";

function decode(value: string): Buffer<ArrayBuffer> | undefined {
	const bytes = Buffer.from(value, "base64url");
	return bytes.toString("base64url") === value ? bytes : undefined;
}

/** Canonical uncompressed P-256 encoding. HPKE validates ephemeral points on import. */
export function decodeMailPoint(value: string): Buffer<ArrayBuffer> | undefined {
	if (value.length !== 87) return;
	const bytes = decode(value);
	return bytes?.[0] === 4 ? bytes : undefined;
}

/** The DER prefix of an uncompressed P-256 public key. */
const SPKI = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/** Validate long-lived keys on the curve before registering or pinning a binding. */
export function isSealingKey(value: unknown): value is string {
	const point = typeof value === "string" && decodeMailPoint(value);
	if (!point) return false;
	try {
		createPublicKey({ key: Buffer.concat([SPKI, point]), type: "spki", format: "der" });
		return true;
	} catch {
		return false;
	}
}

function wrappedKey(value: string): boolean {
	if (!value.startsWith(PEER_MAIL_PREFIX)) return false;
	const [point, ciphertext, extra] = value.slice(PEER_MAIL_PREFIX.length).split(".", 3);
	// 32 bytes written as 43 base64url characters, then the 16-byte HPKE tag.
	return extra === undefined && !!decodeMailPoint(point) && !!ciphertext && decode(ciphertext)?.length === 43 + 16;
}

function recipient(pair: unknown): pair is [string, string] {
	if (!Array.isArray(pair) || pair.length !== 2) return false;
	const [id, key] = pair;
	return typeof id === "string" && isUuid(id) && typeof key === "string" && wrappedKey(key);
}

/** Syntax only. Keep the exact encoded recipients segment for the payload's associated data. */
export function parsePeerMail(body: string): { pairs: [string, string][]; recipients: string; payload: Buffer<ArrayBuffer> } | undefined {
	if (!body.startsWith(PEER_MAIL_V2_PREFIX) || body.length > MAX_BODY_BYTES) return;
	const [recipients, ciphertext, extra] = body.slice(PEER_MAIL_V2_PREFIX.length).split(".", 3);
	if (extra !== undefined || !recipients || !ciphertext) return;
	const text = decode(recipients)?.toString("utf8");
	const payload = decode(ciphertext);
	if (!text || !payload || payload.length <= 12 + 16) return;
	let pairs: unknown;
	try {
		pairs = JSON.parse(text);
	} catch {
		return;
	}
	if (!Array.isArray(pairs) || !pairs.length || pairs.length > 64 || !pairs.every(recipient)) return;
	const ids = new Set<string>();
	for (const [id] of pairs) {
		if (ids.has(id)) return;
		ids.add(id);
	}
	if (JSON.stringify(pairs) !== text) return;
	return { pairs, recipients, payload };
}

/** Routing information only: neither the sender's signature nor the ciphertext is authenticated here. */
export function peerRecipients(body: string): string[] | undefined {
	return parsePeerMail(body)?.pairs.map(([id]) => id);
}
