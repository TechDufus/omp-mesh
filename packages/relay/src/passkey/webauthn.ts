/**
 * The relay's side of the two WebAuthn ceremonies (https://www.w3.org/TR/webauthn-3/, §7.1 and §7.2), with WebCrypto.
 * The numbers in comments are the steps there. Attestation is not asked for: `none`, or the credential's signature over
 * itself (`packed` without a certificate), which a browser may pass on either way.
 */
import { type Cbor, CborError, readCbor } from "./cbor";

export class PasskeyRefused extends Error {}

/** Annotated, so that what follows a call is known not to run. */
const refuse: (why: string) => never = why => {
	throw new PasskeyRefused(why);
};

/** ES256, EdDSA with Ed25519, and RS256, by their COSE numbers, in the order preferred. */
export const ALGORITHMS = [-7, -8, -257] as const;
export type Algorithm = (typeof ALGORITHMS)[number];

const IMPORT = {
	[-7]: { name: "ECDSA", namedCurve: "P-256" },
	[-8]: { name: "Ed25519" },
	[-257]: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
} as const;
const VERIFY = { [-7]: { name: "ECDSA", hash: "SHA-256" }, [-8]: { name: "Ed25519" }, [-257]: { name: "RSASSA-PKCS1-v1_5" } } as const;

export interface PublicKey {
	alg: Algorithm;
	jwk: JsonWebKey;
}

export interface Expected {
	/** base64url, as it was given to the browser. */
	challenge: string;
	origin: string;
	rpId: string;
}

const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;
const ED = 0x80;

/** base64url without padding, in its one canonical spelling. */
export function decode(text: string): Buffer<ArrayBuffer> {
	const bytes = Buffer.from(text, "base64url");
	return bytes.toString("base64url") === text ? bytes : refuse("a value that is not base64url");
}

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Buffer> => Buffer.from(await crypto.subtle.digest("SHA-256", bytes));

const strictText = new TextDecoder("utf-8", { fatal: true });

/** Steps 5 to 11 (§7.1) and 8 to 14 (§7.2): what the browser says it did, and where. */
function checkClient(bytes: Uint8Array<ArrayBuffer>, type: "webauthn.create" | "webauthn.get", expected: Expected): void {
	let client: unknown;
	try {
		client = JSON.parse(strictText.decode(bytes));
	} catch {
		refuse("the client data is not JSON");
	}
	if (typeof client !== "object" || client === null) refuse("the client data is not an object");
	const said = client;
	const field = (name: string): unknown => Reflect.get(said, name);
	if (field("type") !== type) refuse("the answer is to another kind of request");
	if (field("challenge") !== expected.challenge) refuse("the challenge is not the one asked");
	if (field("origin") !== expected.origin) refuse(`it was made at another address than ${expected.origin}`);
	if (field("crossOrigin") === true || field("topOrigin") !== undefined) refuse("it was made inside another site's frame");
}

interface AuthenticatorData {
	flags: number;
	signCount: number;
	credential?: { id: Uint8Array<ArrayBuffer>; key: Map<number | string, Cbor> };
}

/** §6.1: the RP id's hash, flags, counter, and what the flags say follows; nothing else may. */
async function authenticatorData(bytes: Uint8Array<ArrayBuffer>, rpId: string): Promise<AuthenticatorData> {
	if (bytes.length < 37) refuse("the authenticator data is too short");
	// Step 14 (§7.1) and 15 (§7.2).
	if (!(await sha256(Buffer.from(rpId))).equals(bytes.subarray(0, 32))) refuse("it was made for another site");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const flags = bytes[32];
	const data: AuthenticatorData = { flags, signCount: view.getUint32(33) };
	let at = 37;
	if (flags & AT) {
		if (bytes.length < at + 18) refuse("the credential data is too short");
		const length = view.getUint16(at + 16);
		// Step 25 (§7.1).
		if (length > 1023 || bytes.length < at + 18 + length) refuse("the credential id is too long");
		const id = bytes.subarray(at + 18, at + 18 + length);
		const { value, end } = readCbor(bytes, at + 18 + length);
		if (!(value instanceof Map)) refuse("the credential key is not a map");
		data.credential = { id, key: value };
		at = end;
	}
	if (flags & ED) {
		const { value, end } = readCbor(bytes, at);
		if (!(value instanceof Map)) refuse("the extensions are not a map");
		at = end;
	}
	if (at !== bytes.length) refuse("the authenticator data has something left over");
	// Step 15 and 16 (§7.1), 16 and 17 (§7.2): a person was there and proved who they are to the authenticator.
	if (!(flags & UP)) refuse("nobody was there");
	if (!(flags & UV)) refuse("the authenticator did not verify who used it; set a PIN or a fingerprint on it");
	// Step 17 (§7.1), 18 (§7.2).
	if (flags & BS && !(flags & BE)) refuse("a credential that is backed up but cannot be");
	return data;
}

/** A COSE key of one of the three algorithms (RFC 9052, RFC 9053, RFC 8230), with nothing else in it. */
async function publicKey(key: Map<number | string, Cbor>): Promise<PublicKey> {
	const bytes = (label: number, min: number, max: number): string => {
		const value = key.get(label);
		return value instanceof Uint8Array && value.length >= min && value.length <= max ? Buffer.from(value).toString("base64url") : refuse("the credential key is malformed");
	};
	const [kty, alg] = [key.get(1), key.get(3)];
	let found: PublicKey;
	if (kty === 2 && alg === -7 && key.get(-1) === 1 && key.size === 5) found = { alg, jwk: { kty: "EC", crv: "P-256", x: bytes(-2, 32, 32), y: bytes(-3, 32, 32) } };
	else if (kty === 1 && alg === -8 && key.get(-1) === 6 && key.size === 4) found = { alg, jwk: { kty: "OKP", crv: "Ed25519", x: bytes(-2, 32, 32) } };
	// From 2048 to 4096 bits.
	else if (kty === 3 && alg === -257 && key.size === 4) found = { alg, jwk: { kty: "RSA", n: bytes(-1, 256, 512), e: bytes(-2, 1, 4) } };
	// Step 20 (§7.1).
	else return refuse("the credential key is of a kind not offered");
	try {
		await crypto.subtle.importKey("jwk", found.jwk, IMPORT[found.alg], false, ["verify"]);
	} catch {
		refuse("the credential key is not a key");
	}
	return found;
}

/** ECDSA signatures come as ASN.1 DER (§6.5.5) and WebCrypto takes the two numbers side by side. Read strictly. */
function rawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
	const raw = new Uint8Array(64);
	if (der[0] !== 0x30 || der[1] !== der.length - 2) refuse("the signature is malformed");
	let at = 2;
	for (const offset of [0, 32]) {
		const length = der[at + 1];
		if (der[at] !== 0x02 || !(length >= 1 && length <= 33) || at + 2 + length > der.length) refuse("the signature is malformed");
		let number = der.subarray(at + 2, at + 2 + length);
		at += 2 + length;
		// Positive, and with a leading zero only where the next byte would read as a sign.
		if (number[0] & 0x80 || (number[0] === 0 && number.length > 1 && !(number[1] & 0x80))) refuse("the signature is malformed");
		if (number[0] === 0 && number.length > 1) number = number.subarray(1);
		if (number.length > 32) refuse("the signature is malformed");
		raw.set(number, offset + 32 - number.length);
	}
	if (at !== der.length) refuse("the signature has something left over");
	return raw;
}

/** Step 21 (§7.2): over the authenticator data and the hash of the client data, exactly as they came. */
async function signed(key: PublicKey, signature: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>, client: Uint8Array<ArrayBuffer>): Promise<boolean> {
	const imported = await crypto.subtle.importKey("jwk", key.jwk, IMPORT[key.alg], false, ["verify"]);
	const over = Buffer.concat([data, await sha256(client)]);
	return crypto.subtle.verify(VERIFY[key.alg], imported, key.alg === -7 ? rawSignature(signature) : signature, over);
}

export interface Registration {
	/** `credential.id`, base64url. */
	credential_id: string;
	client_data: string;
	attestation_object: string;
}

export interface NewCredential {
	publicKey: PublicKey;
	signCount: number;
	backupEligible: boolean;
}

/** §7.1. That the credential is nobody's yet (step 26) is for whoever stores it. */
export async function verifyRegistration(expected: Expected, given: Registration): Promise<NewCredential> {
	try {
		const client = decode(given.client_data);
		checkClient(client, "webauthn.create", expected);
		// Step 13.
		const bytes = decode(given.attestation_object);
		const { value: attestation, end } = readCbor(bytes);
		if (!(attestation instanceof Map) || attestation.size !== 3 || end !== bytes.length) refuse("the attestation object is malformed");
		const [fmt, statement, authData] = [attestation.get("fmt"), attestation.get("attStmt"), attestation.get("authData")];
		if (!(authData instanceof Uint8Array) || !(statement instanceof Map)) refuse("the attestation object is malformed");
		const data = await authenticatorData(authData, expected.rpId);
		const { credential } = data;
		if (!credential) refuse("no credential was made");
		if (Buffer.from(credential.id).toString("base64url") !== given.credential_id) refuse("the credential id is not the one in the authenticator data");
		const key = await publicKey(credential.key);
		// Steps 21 to 24.
		if (fmt === "packed") {
			const signature = statement.get("sig");
			if (statement.size !== 2 || statement.get("alg") !== key.alg || !(signature instanceof Uint8Array)) refuse("only the credential's own attestation is taken");
			if (!(await signed(key, signature, authData, client))) refuse("the attestation signature is wrong");
		} else if (fmt !== "none" || statement.size !== 0) refuse("attestation was not asked for");
		return { publicKey: key, signCount: data.signCount, backupEligible: (data.flags & BE) !== 0 };
	} catch (error) {
		if (error instanceof CborError) refuse(`the answer is malformed: ${error.message}`);
		throw error;
	}
}

export interface Assertion {
	client_data: string;
	authenticator_data: string;
	signature: string;
}

export interface Stored {
	publicKey: PublicKey;
	signCount: number;
	backupEligible: boolean;
}

/** §7.2 from step 7; which credential and whose (steps 5 and 6) is for whoever looked it up. Answers the new counter. */
export async function verifyAssertion(expected: Expected, stored: Stored, given: Assertion): Promise<{ signCount: number }> {
	try {
		const client = decode(given.client_data);
		checkClient(client, "webauthn.get", expected);
		const bytes = decode(given.authenticator_data);
		const data = await authenticatorData(bytes, expected.rpId);
		if (data.credential) refuse("an assertion that carries a new credential");
		// Step 19.
		if (((data.flags & BE) !== 0) !== stored.backupEligible) refuse("the passkey says otherwise than before whether it can be backed up");
		if (!(await signed(stored.publicKey, decode(given.signature), bytes, client))) refuse("the signature is wrong");
		// Step 22: authenticators that keep no counter say 0 every time; one that counted must have gone on.
		if ((data.signCount !== 0 || stored.signCount !== 0) && data.signCount <= stored.signCount) {
			refuse("the passkey's counter went back, as when it was copied; remove it and register another");
		}
		return { signCount: data.signCount };
	} catch (error) {
		if (error instanceof CborError) refuse(`the answer is malformed: ${error.message}`);
		throw error;
	}
}
