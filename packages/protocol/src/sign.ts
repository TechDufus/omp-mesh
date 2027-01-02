import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";

/** The fixed DER prefix of an Ed25519 public key; the 32 raw bytes follow. */
const SPKI = Buffer.from("302a300506032b6570032100", "hex");

export interface KeyPair {
	/** Raw public key, base64url. */
	publicKey: string;
	privateKey: KeyObject;
}

export function generateKey(): KeyPair {
	const { privateKey } = generateKeyPairSync("ed25519");
	return fromPrivate(privateKey);
}

/** The PEM text of a private key, for a file only its owner can read. */
export function exportKey(key: KeyPair): string {
	return key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

export function importKey(pem: string): KeyPair {
	return fromPrivate(createPrivateKey(pem));
}

function fromPrivate(privateKey: KeyObject): KeyPair {
	const der = createPublicKey(privateKey).export({ type: "spki", format: "der" });
	return { publicKey: der.subarray(SPKI.length).toString("base64url"), privateKey };
}

export const newNonce = (): string => randomBytes(32).toString("base64url");
export const newSecret = (): string => randomBytes(32).toString("base64url");
export const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");

/**
 * What a signature or MAC covers. Each kind has its own label, so none can be passed off as another, and the fields are
 * a JSON array, so no two different lists give the same bytes.
 */
export type Statement =
	/** `member` is `""` when the challenge names none. */
	| ["challenge", relayKey: string, clientNonce: string, relayNonce: string, owners: string[], member: string]
	| ["enroll", relayKey: string, clientNonce: string, relayNonce: string, code: string, secret: string, deviceKey: string, name: string]
	| ["catalog-get", relayKey: string, clientNonce: string, relayNonce: string, device: string]
	| ["leave", relayKey: string, clientNonce: string, relayNonce: string, device: string]
	| ["hello", relayKey: string, clientNonce: string, relayNonce: string, device: string, instance: string, agentKey: string, projects: string[], opened: boolean]
	| ["catalog", relayKey: string, payload: string]
	/** "This key is another device of the same person." */
	| ["device", relayKey: string, member: string, deviceKey: string]
	| ["mail-device", relayKey: string, member: string, deviceId: string, deviceName: string, signingKey: string, encryptionKey: string]
	| ["message", relayKey: string, id: string, kind: string, from: string, to: string, project: string, body: string, replyTo: string, hops: number, sentAt: number];

function bytes(statement: Statement): Buffer {
	return Buffer.from(JSON.stringify(["omp-mesh/1", ...statement]));
}

export function signStatement(key: KeyPair, statement: Statement): string {
	return sign(null, bytes(statement), key.privateKey).toString("base64url");
}

const KEY_CACHE_MAX = 2048;
const keyCache = new Map<string, KeyObject>();

function publicKeyObject(publicKey: string): KeyObject | undefined {
	const cached = keyCache.get(publicKey);
	if (cached !== undefined) return cached;
	const raw = Buffer.from(publicKey, "base64url");
	if (raw.length !== 32) return undefined;
	try {
		const der = Buffer.allocUnsafe(SPKI.length + 32);
		SPKI.copy(der, 0);
		raw.copy(der, SPKI.length);
		const key = createPublicKey({ key: der, type: "spki", format: "der" });
		if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
		keyCache.set(publicKey, key);
		return key;
	} catch {
		// Not a point on the curve.
		return undefined;
	}
}

export function verifyStatement(publicKey: string, statement: Statement, signature: string): boolean {
	const key = publicKeyObject(publicKey);
	if (key === undefined) return false;
	const sig = Buffer.from(signature, "base64url");
	if (sig.length !== 64) return false;
	try {
		return verify(null, bytes(statement), key, sig);
	} catch {
		return false;
	}
}

/** Proves to whoever made a code that this device key was typed in with it. The relay never learns `vouch`. */
export function vouchMac(vouch: string, relayKey: string, deviceKey: string): string {
	return createHmac("sha256", Buffer.from(vouch, "base64url")).update(JSON.stringify(["omp-mesh/1", "vouch", relayKey, deviceKey])).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

/** Names one conversation to the relay without telling it omp's session id. */
export function agentKey(relayKey: string, sessionId: string): string {
	return sha256(JSON.stringify(["omp-mesh/1", "agent", relayKey, sessionId]));
}
