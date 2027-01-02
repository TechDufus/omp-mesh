import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, open as openFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { decodeMailPoint, type Envelope, isName, isUuid, type MailDevice, parseAddress, parsePeerMail, PEER_MAIL_PREFIX, PEER_MAIL_V2_PREFIX, verifyStatement } from "@omp-mesh/protocol";

type Scope = Pick<Envelope, "id" | "from" | "to" | "project">;

const version = PEER_MAIL_PREFIX.slice(0, -1);
const domain = "omp-mesh:peer-mail:hpke1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const info = encoder.encode(domain);
const kem = new DhkemP256HkdfSha256();
const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
const algorithm = { name: "ECDH", namedCurve: "P-256" };

function route(scope: Scope) {
	const from = parseAddress(scope.from);
	const to = parseAddress(scope.to);
	if (!isUuid(scope.id) || !isName(scope.project) || from?.kind !== "conversation" || !to || to.kind === "anyone" || to.member === from.member) return;
	if (to.kind === "person" && to.project !== scope.project) return;
	return to;
}

function decode(raw: string): Buffer<ArrayBuffer> | undefined {
	const bytes = Buffer.from(raw, "base64url");
	return bytes.toString("base64url") === raw ? bytes : undefined;
}

/** The signing key must bind this exact recipient on this relay, not just a matching device name. */
export function signedBinding(relay: string, member: string, { id, name, key, encryption_key, sig }: MailDevice): boolean {
	return Buffer.from(key, "base64url").toString("base64url") === key &&
		verifyStatement(key, ["mail-device", relay, member, id, name, key, encryption_key], sig);
}

async function readKey(file: string): Promise<{ bytes: Buffer<ArrayBuffer>; stamp: string } | undefined> {
	const handle = await openFile(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	});
	if (!handle) return;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("Peer mail key is not a private file");
		return { bytes: await handle.readFile(), stamp: `${stat.ino}:${stat.size}:${stat.mtimeMs}` };
	} finally {
		await handle.close();
	}
}

async function publishKey(file: string, pkcs8: ArrayBuffer): Promise<boolean> {
	const temp = `${file}.${crypto.randomUUID()}`;
	const handle = await openFile(temp, "wx", 0o600);
	try {
		try {
			await handle.writeFile(new Uint8Array(pkcs8));
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		// A concurrent initializer wins only by publishing its complete key first.
		await link(temp, file);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
		throw error;
	} finally {
		await unlink(temp);
	}
}

function publicFromPrivate(pkcs8: Buffer<ArrayBuffer>): Promise<CryptoKey> {
	const key = createPrivateKey({ key: pkcs8, type: "pkcs8", format: "der" });
	const spki = createPublicKey(key).export({ type: "spki", format: "der" });
	return crypto.subtle.importKey("spki", spki, algorithm, true, []);
}

/** Cross-account mail uses HPKE base mode; the surrounding Ed25519 envelope authenticates the sender. */
export class SealedMail {
	readonly #file: string;
	readonly #relayKey: string;
	#cachedKey: { stamp: string; pair: { privateKey: CryptoKey; publicKey: CryptoKey }; serializedPublic?: string } | undefined;

	constructor(relayDir: string, relayKey: string) {
		this.#file = join(relayDir, "peer-mail.key");
		this.#relayKey = relayKey;
	}

	async #loadKeyPair(): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey } | undefined> {
		const loaded = await readKey(this.#file);
		if (!loaded) {
			this.#cachedKey = undefined;
			return undefined;
		}
		if (this.#cachedKey?.stamp === loaded.stamp) return this.#cachedKey.pair;
		const [privateKey, publicKey] = await Promise.all([
			crypto.subtle.importKey("pkcs8", loaded.bytes, algorithm, false, ["deriveBits"]),
			publicFromPrivate(loaded.bytes),
		]);
		const pair = { privateKey, publicKey };
		this.#cachedKey = { stamp: loaded.stamp, pair };
		return pair;
	}

	/** Only publishing our binding may initialize peer mail; receiving a message never creates a key. */
	async publicKey(): Promise<string> {
		let loaded = await readKey(this.#file);
		if (!loaded) {
			const { privateKey, publicKey } = await kem.generateKeyPair();
			if (await publishKey(this.#file, await crypto.subtle.exportKey("pkcs8", privateKey))) {
				return Buffer.from(await kem.serializePublicKey(publicKey)).toString("base64url");
			}
			loaded = await readKey(this.#file);
			if (!loaded) throw new Error("Peer mail key disappeared during setup");
		}
		if (this.#cachedKey?.stamp === loaded.stamp && this.#cachedKey.serializedPublic) return this.#cachedKey.serializedPublic;
		const pair = await this.#loadKeyPair();
		if (!pair) throw new Error("Peer mail key disappeared during setup");
		const serialized = Buffer.from(await kem.serializePublicKey(pair.publicKey)).toString("base64url");
		if (this.#cachedKey) this.#cachedKey.serializedPublic = serialized;
		return serialized;
	}

	#aad({ id, from, to, project }: Scope): Uint8Array<ArrayBuffer> {
		return encoder.encode(JSON.stringify([domain, this.#relayKey, id, from, to, project]));
	}

	#payload(iv: Uint8Array<ArrayBuffer>, { id, from, to, project }: Scope, recipients: string) {
		const additionalData = encoder.encode(JSON.stringify(["omp-mesh:peer-mail:hpke2", this.#relayKey, id, from, to, project, recipients]));
		return { name: "AES-GCM", iv, additionalData };
	}

	/** One payload for a person's verified devices. A conversation gets exactly its own device's wrap. */
	async sealFor(recipients: readonly MailDevice[], text: string, scope: Scope): Promise<string> {
		const to = route(scope);
		if (!to || !text || !text.isWellFormed()) throw new Error("Invalid peer message");
		if (to.kind === "conversation") {
			recipients = recipients.filter(device => device.name === to.device);
			if (recipients.length !== 1) throw new Error("No unique device for that conversation");
		}
		if (!recipients.length || recipients.length > 64) throw new Error("Invalid peer device count");
		const ids = new Set<string>();
		for (const device of recipients) {
			if (!isUuid(device.id) || ids.has(device.id) || !signedBinding(this.#relayKey, to.member, device)) throw new Error("Invalid peer device");
			ids.add(device.id);
		}
		const raw = randomBytes(32);
		const secret = raw.toString("base64url");
		const pairs = await Promise.all(recipients.map(async device => [device.id, await this.seal(device.encryption_key, secret, scope)]));
		const header = Buffer.from(JSON.stringify(pairs)).toString("base64url");
		const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
		const iv = randomBytes(12);
		const ct = await crypto.subtle.encrypt(this.#payload(iv, scope, header), key, encoder.encode(text));
		return `${PEER_MAIL_V2_PREFIX}${header}.${Buffer.concat([iv, new Uint8Array(ct)]).toString("base64url")}`;
	}

	async openFor(deviceId: string, wire: string, scope: Scope): Promise<string | undefined> {
		const to = route(scope);
		if (!to) return;
		const body = parsePeerMail(wire);
		if (!body || (to.kind === "conversation" && body.pairs.length !== 1)) return;
		const wrapped = body.pairs.find(([id]) => id === deviceId);
		if (!wrapped) return;
		const secret = await this.open(wrapped[1], scope);
		const raw = secret && decode(secret);
		if (!raw || raw.length !== 32) return;
		try {
			const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
			const { payload, recipients } = body;
			const clear = await crypto.subtle.decrypt(this.#payload(payload.subarray(0, 12), scope, recipients), key, payload.subarray(12));
			return decoder.decode(clear);
		} catch {
			return undefined;
		}
	}

	async seal(recipientKey: string, text: string, scope: Scope): Promise<string> {
		const raw = decodeMailPoint(recipientKey);
		if (!raw) throw new Error("Invalid peer sealing key");
		if (!text.isWellFormed()) throw new Error("Peer mail must be valid Unicode");
		const recipientPublicKey = await kem.deserializePublicKey(raw);
		const { enc, ct } = await suite.seal({ recipientPublicKey, info }, encoder.encode(text), this.#aad(scope));
		return `${PEER_MAIL_PREFIX}${Buffer.from(enc).toString("base64url")}.${Buffer.from(ct).toString("base64url")}`;
	}

	async open(wire: string, scope: Scope): Promise<string | undefined> {
		const [tag, raw, ciphertext, extra] = wire.split(".", 4);
		if (tag !== version || !raw || !ciphertext || extra !== undefined) return;
		const enc = decodeMailPoint(raw);
		if (!enc) return;
		const ct = decode(ciphertext);
		if (!ct || ct.length < 16) return;
		try {
			const recipientKey = await this.#loadKeyPair();
			if (!recipientKey) return;
			return decoder.decode(await suite.open({ enc, recipientKey, info }, ct, this.#aad(scope)));
		} catch {
			return undefined;
		}
	}
}
