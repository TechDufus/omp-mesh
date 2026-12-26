import { createPrivateKey, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { link, open as openFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { type Envelope, PEER_MAIL_PREFIX } from "@omp-mesh/protocol";

type Scope = Pick<Envelope, "id" | "from" | "to" | "project">;

const version = PEER_MAIL_PREFIX.slice(0, -1);
const domain = "omp-mesh:peer-mail:hpke1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const info = encoder.encode(domain);
const kem = new DhkemP256HkdfSha256();
const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
const algorithm = { name: "ECDH", namedCurve: "P-256" };

function decode(raw: string): Buffer<ArrayBuffer> | undefined {
	const bytes = Buffer.from(raw, "base64url");
	return bytes.toString("base64url") === raw ? bytes : undefined;
}

function point(raw: string): Buffer<ArrayBuffer> | undefined {
	if (raw.length !== 87) return;
	const bytes = decode(raw);
	return bytes?.length === 65 && bytes[0] === 4 ? bytes : undefined;
}

/** Canonical uncompressed P-256 point encoding. HPKE checks the point itself at import. */
export function isSealingKey(raw: unknown): raw is string {
	return typeof raw === "string" && point(raw) !== undefined;
}

async function readKey(file: string): Promise<Buffer<ArrayBuffer> | undefined> {
	const handle = await openFile(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	});
	if (!handle) return;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("Peer mail key is not a private file");
		return await handle.readFile();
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

	constructor(relayDir: string, relayKey: string) {
		this.#file = join(relayDir, "peer-mail.key");
		this.#relayKey = relayKey;
	}

	/** Only an explicit request for the public key may initialize peer mail. */
	async publicKey(): Promise<string> {
		let pkcs8 = await readKey(this.#file);
		if (!pkcs8) {
			const { privateKey, publicKey } = await kem.generateKeyPair();
			if (await publishKey(this.#file, await crypto.subtle.exportKey("pkcs8", privateKey))) {
				return Buffer.from(await kem.serializePublicKey(publicKey)).toString("base64url");
			}
			pkcs8 = await readKey(this.#file);
			if (!pkcs8) throw new Error("Peer mail key disappeared during setup");
		}
		return Buffer.from(await kem.serializePublicKey(await publicFromPrivate(pkcs8))).toString("base64url");
	}

	#aad({ id, from, to, project }: Scope): Uint8Array<ArrayBuffer> {
		return encoder.encode(JSON.stringify([domain, this.#relayKey, id, from, to, project]));
	}

	async seal(recipientKey: string, text: string, scope: Scope): Promise<string> {
		const raw = point(recipientKey);
		if (!raw) throw new Error("Invalid peer sealing key");
		if (!text.isWellFormed()) throw new Error("Peer mail must be valid Unicode");
		const recipientPublicKey = await kem.deserializePublicKey(raw);
		const { enc, ct } = await suite.seal({ recipientPublicKey, info }, encoder.encode(text), this.#aad(scope));
		return `${PEER_MAIL_PREFIX}${Buffer.from(enc).toString("base64url")}.${Buffer.from(ct).toString("base64url")}`;
	}

	async open(wire: string, scope: Scope): Promise<string | undefined> {
		const [tag, raw, ciphertext, extra] = wire.split(".", 4);
		if (tag !== version || !raw || !ciphertext || extra !== undefined) return;
		const enc = point(raw);
		if (!enc) return;
		const ct = decode(ciphertext);
		if (!ct || ct.length < 16) return;
		try {
			const pkcs8 = await readKey(this.#file);
			if (!pkcs8) return;
			const [privateKey, publicKey] = await Promise.all([
				crypto.subtle.importKey("pkcs8", pkcs8, algorithm, false, ["deriveBits"]),
				publicFromPrivate(pkcs8),
			]);
			const recipientKey = { privateKey, publicKey };
			return decoder.decode(await suite.open({ enc, recipientKey, info }, ct, this.#aad(scope)));
		} catch {
			return undefined;
		}
	}
}
