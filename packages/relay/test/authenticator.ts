/**
 * A passkey authenticator and the browser around it, in software: it makes and signs what a real one would, byte for
 * byte, and on request gets one thing wrong.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import type { Output } from "@omp-mesh/api";

export type Algorithm = -7 | -8 | -257;

export const UP = 0x01;
export const UV = 0x04;
export const BE = 0x08;
export const BS = 0x10;
export const AT = 0x40;
export const ED = 0x80;

/** What to get wrong. Every part left out is as it should be. */
export interface Fault {
	/** Fields of the client data, over what the browser would write. */
	client?: Record<string, unknown>;
	rpId?: string;
	flags?: number;
	count?: number;
	/** The authenticator data as sent, after it was made. */
	authData?: (data: Buffer) => Buffer;
	/** The signature as sent. */
	signature?: (signature: Buffer) => Buffer;
	/** Signs with a key that is not the credential's. */
	otherKey?: boolean;
	userHandle?: string;
	/** The attestation statement and its format, in place of `none`; `packed` signs as the credential itself. */
	attestation?: "packed" | { fmt: string; statement: Map<string, unknown> };
	/** The credential's public key as COSE. */
	coseKey?: (key: Map<number, unknown>) => Map<number, unknown>;
	/** The whole attestation object, after it was made. */
	object?: (object: Buffer) => Buffer;
}

/** CBOR in its canonical shortest form, of what WebAuthn uses. */
export function cbor(value: unknown): Buffer {
	const head = (major: number, length: number): Buffer => {
		if (length < 24) return Buffer.from([(major << 5) | length]);
		const size = length < 0x100 ? 1 : length < 0x10000 ? 2 : 4;
		const out = Buffer.alloc(1 + size);
		out[0] = (major << 5) | (23 + (size === 4 ? 3 : size));
		out.writeUIntBE(length, 1, size);
		return out;
	};
	if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
	if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
	if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
	if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
	throw new Error(`no CBOR for ${String(value)}`);
}

const hash = (data: string | Buffer): Buffer => createHash("sha256").update(data).digest();
const b64 = (data: Buffer | string): string => Buffer.from(data).toString("base64url");

interface Held {
	id: Buffer;
	privateKey: KeyObject;
	rpId: string;
	userHandle: string;
	count: number;
}

function keyPair(alg: Algorithm): { privateKey: KeyObject; cose: Map<number, unknown> } {
	const { privateKey, publicKey } =
		alg === -7 ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : alg === -8 ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = publicKey.export({ format: "jwk" });
	const bytes = (field: string | undefined) => Buffer.from(field ?? "", "base64url");
	const cose = new Map<number, unknown>(
		alg === -7
			? [[1, 2], [3, -7], [-1, 1], [-2, bytes(jwk.x)], [-3, bytes(jwk.y)]]
			: alg === -8
				? [[1, 1], [3, -8], [-1, 6], [-2, bytes(jwk.x)]]
				: [[1, 3], [3, -257], [-1, bytes(jwk.n)], [-2, bytes(jwk.e)]],
	);
	return { privateKey, cose };
}

const signWith = (key: KeyObject, data: Buffer): Buffer => sign(key.asymmetricKeyType === "ed25519" ? null : "sha256", data, key);

export class Authenticator {
	readonly #held = new Map<string, Held>();

	constructor(
		readonly alg: Algorithm = -7,
		/** Whether it keeps a signature counter, as a security key does, or says 0 always, as most passkeys do. */
		readonly counts = false,
		/** Backed up by its provider. */
		readonly synced = !counts,
	) {}

	#flags(): number {
		return UP | UV | (this.synced ? BE | BS : 0);
	}

	/** What `navigator.credentials.create` answers with, at `origin`. */
	create(options: Output<"me.passkeyOptions">, origin: string, fault: Fault = {}) {
		if (!options.algorithms.includes(this.alg)) throw new Error(`the relay does not ask for ${this.alg}`);
		const { privateKey, cose } = keyPair(this.alg);
		const id = randomBytes(32);
		const client = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false, ...fault.client }));
		const count = Buffer.alloc(4);
		count.writeUInt32BE(fault.count ?? (this.counts ? 1 : 0));
		const length = Buffer.alloc(2);
		length.writeUInt16BE(id.length);
		let authData: Buffer = Buffer.concat([
			hash(fault.rpId ?? options.rp.id),
			Buffer.from([fault.flags ?? this.#flags() | AT]),
			count,
			Buffer.alloc(16),
			length,
			id,
			cbor(fault.coseKey?.(cose) ?? cose),
		]);
		authData = fault.authData?.(authData) ?? authData;
		let fmt = "none";
		let statement = new Map<string, unknown>();
		if (fault.attestation === "packed") {
			const signature = signWith(fault.otherKey ? keyPair(this.alg).privateKey : privateKey, Buffer.concat([authData, hash(client)]));
			[fmt, statement] = ["packed", new Map<string, unknown>([["alg", this.alg], ["sig", fault.signature?.(signature) ?? signature]])];
		} else if (fault.attestation) ({ fmt, statement } = fault.attestation);
		const object = cbor(new Map<string, unknown>([["fmt", fmt], ["attStmt", statement], ["authData", authData]]));
		this.#held.set(b64(id), { id, privateKey, rpId: options.rp.id, userHandle: options.user.id, count: this.counts ? 1 : 0 });
		return { credential_id: b64(id), client_data: b64(client), attestation_object: b64(fault.object?.(object) ?? object), transports: ["internal"] };
	}

	/** What `navigator.credentials.get` answers with: the first credential it holds of those allowed. */
	get(options: Output<"session.passkeyOptions">, origin: string, fault: Fault = {}) {
		const held = options.allow.map(each => this.#held.get(each.id)).find(each => each !== undefined && each.rpId === options.rp_id);
		if (!held) throw new Error("this authenticator holds none of those");
		if (this.counts) held.count++;
		const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false, ...fault.client }));
		const count = Buffer.alloc(4);
		count.writeUInt32BE(fault.count ?? held.count);
		let authData: Buffer = Buffer.concat([hash(fault.rpId ?? held.rpId), Buffer.from([fault.flags ?? this.#flags()]), count]);
		authData = fault.authData?.(authData) ?? authData;
		const signature = signWith(fault.otherKey ? keyPair(this.alg).privateKey : held.privateKey, Buffer.concat([authData, hash(client)]));
		return {
			credential_id: b64(held.id),
			client_data: b64(client),
			authenticator_data: b64(authData),
			signature: b64(fault.signature?.(signature) ?? signature),
			user_handle: fault.userHandle ?? held.userHandle,
		};
	}
}
