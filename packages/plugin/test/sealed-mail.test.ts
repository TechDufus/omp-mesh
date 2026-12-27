import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { generateKey, isSealingKey, type MailDevice, peerRecipients, signStatement } from "@omp-mesh/protocol";
import { SealedMail } from "../src/sealed-mail";

const relay = "relay-public-key";
const scope = { id: "00000000-0000-7000-8000-000000000001", from: "alice@laptop.1", to: "bob@web-app", project: "web-app" };

async function device(name: string, mail: SealedMail): Promise<MailDevice> {
	const signer = generateKey();
	const key = signer.publicKey;
	const id = crypto.randomUUID();
	const encryption_key = await mail.publicKey();
	const sig = signStatement(signer, ["mail-device", relay, "bob", id, name, key, encryption_key]);
	return { id, name, key, encryption_key, sig, certs: [] };
}

// For these encodings the last digit has unused low bits. A permissive decoder accepts this alias.
function alias(canonical: string): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	return canonical.slice(0, -1) + alphabet[alphabet.indexOf(canonical.slice(-1)) + 1];
}

function tamper(encoded: string): string {
	const bytes = Buffer.from(encoded, "base64url");
	bytes[0] ^= 1;
	return bytes.toString("base64url");
}

describe("sealed peer mail", () => {
	let dir: string;
	let file: string;
	let mail: SealedMail;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mesh-sealed-mail-"));
		file = join(dir, "peer-mail.key");
		mail = new SealedMail(dir, relay);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function otherMail() {
		const other = join(dir, "other");
		mkdirSync(other, { mode: 0o700 });
		return new SealedMail(other, relay);
	}

	test("a person gets one authenticated payload readable on either listed device after restart", async () => {
		// Pre-existing deployments already have a PKCS#8 key; upgrading must advertise and use that key.
		const kem = new DhkemP256HkdfSha256();
		const existing = await kem.generateKeyPair();
		writeFileSync(file, new Uint8Array(await crypto.subtle.exportKey("pkcs8", existing.privateKey)), { mode: 0o600 });
		const other = otherMail();
		const desk = await device("desk", mail);
		expect(desk.encryption_key).toBe(Buffer.from(await kem.serializePublicKey(existing.publicKey)).toString("base64url"));
		const laptop = await device("laptop", other);
		const sender = new SealedMail(join(dir, "sender"), relay);
		const text = "\uFEFFreview changes";
		const wire = await sender.sealFor([desk, laptop], text, scope);
		expect(peerRecipients(wire)).toEqual([desk.id, laptop.id]);
		expect(await new SealedMail(dir, relay).openFor(desk.id, wire, scope)).toBe(text);
		expect(await other.openFor(laptop.id, wire, scope)).toBe(text);
		expect(await other.openFor(desk.id, wire, scope)).toBeUndefined();
		expect(await mail.openFor(crypto.randomUUID(), wire, scope)).toBeUndefined();
		// The wire format is independently readable with the existing HPKE key material and standard AES-GCM.
		const [, header, body] = wire.split(".");
		const pairs = JSON.parse(Buffer.from(header, "base64url").toString());
		const secret = await mail.open(pairs[0][1], scope);
		const key = await crypto.subtle.importKey("raw", Buffer.from(secret!, "base64url"), "AES-GCM", false, ["decrypt"]);
		const payload = Buffer.from(body, "base64url");
		const aad = Buffer.from(JSON.stringify(["omp-mesh:peer-mail:hpke2", relay, scope.id, scope.from, scope.to, scope.project, header]));
		const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: payload.subarray(0, 12), additionalData: aad }, key, payload.subarray(12));
		expect(Buffer.from(clear).toString()).toBe(text);
	});

	test("a conversation seals only to the named device, without a fallback for a missing or ambiguous target", async () => {
		const other = otherMail();
		const desk = await device("desk", mail);
		const laptop = await device("laptop", other);
		const exact = { ...scope, to: "bob@laptop.4" };
		const wire = await mail.sealFor([desk, laptop], "review changes", exact);
		expect(peerRecipients(wire)).toEqual([laptop.id]);
		expect(await other.openFor(laptop.id, wire, exact)).toBe("review changes");
		expect(await mail.openFor(desk.id, wire, exact)).toBeUndefined();
		expect(await other.openFor(laptop.id, wire, { ...exact, to: "bob@laptop.5" })).toBeUndefined();
		await expect(mail.sealFor([desk], "text", exact)).rejects.toThrow();
		await expect(mail.sealFor([laptop, await device("laptop", mail)], "text", exact)).rejects.toThrow();
		await expect(mail.sealFor([desk, desk], "text", scope)).rejects.toThrow();
		await expect(mail.sealFor([], "text", scope)).rejects.toThrow();
		for (const to of ["anyone@web-app", "bob@api", "carol@web-app", "carol@desk.1"]) {
			await expect(mail.sealFor([desk], "text", { ...scope, to })).rejects.toThrow();
		}
	});

	test("no downgrade or tampering with the recipient list, payload, relay or signed scope", async () => {
		const desk = await device("desk", mail);
		const laptop = await device("laptop", otherMail());
		const wire = await mail.sealFor([desk, laptop], "private", scope);
		expect(await mail.openFor(desk.id, wire, scope)).toBe("private");
		const [tag, header, body] = wire.split(".");
		const [first, second] = JSON.parse(Buffer.from(header, "base64url").toString());
		for (const pairs of [[first], [second, first], [first, [crypto.randomUUID(), second[1]]]]) {
			const changed = `${tag}.${Buffer.from(JSON.stringify(pairs)).toString("base64url")}.${body}`;
			// Still a well-formed envelope with our own wrap untouched.
			expect(peerRecipients(changed)).toContain(desk.id);
			expect(await mail.openFor(desk.id, changed, scope)).toBeUndefined();
		}
		const legacy = await mail.seal(desk.encryption_key, "private", scope);
		for (const bad of ["private", legacy, `${tag}.${header}.${tamper(body)}`]) {
			expect(await mail.openFor(desk.id, bad, scope)).toBeUndefined();
		}
		expect(await new SealedMail(dir, "other-relay").openFor(desk.id, wire, scope)).toBeUndefined();
		for (const changed of [
			{ id: crypto.randomUUID() },
			{ from: "alice@desk.9" },
			{ to: "bob@api", project: "api" },
		]) expect(await mail.openFor(desk.id, wire, { ...scope, ...changed })).toBeUndefined();
	});

	test("the pinned recipient can open a send with standard HPKE and no sender key state", async () => {
		const kem = new DhkemP256HkdfSha256();
		const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
		const recipientKey = await kem.deriveKeyPair(new Uint8Array(32).fill(1));
		const pin = Buffer.from(await kem.serializePublicKey(recipientKey.publicKey)).toString("base64url");
		const text = "\uFEFFreview 🐈";
		const [version, enc, ct] = (await mail.seal(pin, text, scope)).split(".");
		expect(version).toBe("hpke1");
		const info = Buffer.from("omp-mesh:peer-mail:hpke1");
		const aad = Buffer.from('["omp-mesh:peer-mail:hpke1","relay-public-key","00000000-0000-7000-8000-000000000001","alice@laptop.1","bob@web-app","web-app"]');
		const opened = await suite.open({ recipientKey, enc: Buffer.from(enc, "base64url"), info }, Buffer.from(ct, "base64url"), aad);
		expect(Buffer.from(opened).toString("utf8")).toBe(text);
		expect(existsSync(file)).toBe(false);

		expect(isSealingKey(pin)).toBe(true);
		for (const bad of [null, `${pin}=`, alias(pin), ` ${pin}`, tamper(pin), pin.slice(1)]) {
			expect(isSealingKey(bad)).toBe(false);
			if (typeof bad === "string") await expect(mail.seal(bad, text, scope)).rejects.toThrow();
		}
		const offCurve = Buffer.alloc(65);
		offCurve[0] = 4;
		await expect(mail.seal(offCurve.toString("base64url"), text, scope)).rejects.toThrow();
	});

	test("opens only for the addressed key under the exact signed scope and relay", async () => {
		const text = "\uFEFFreview 🐈";
		const wire = await mail.seal(await mail.publicKey(), text, scope);
		expect(await new SealedMail(dir, relay).open(wire, scope)).toBe(text);
		const otherDir = join(dir, "other");
		mkdirSync(otherDir, { mode: 0o700 });
		const other = new SealedMail(otherDir, relay);
		await other.publicKey();
		expect(await other.open(wire, scope)).toBeUndefined();
		expect(await new SealedMail(dir, "different-relay-key").open(wire, scope)).toBeUndefined();
		for (const changed of [
			{ id: "00000000-0000-7000-8000-000000000002" },
			{ from: "alice@laptop.2" },
			{ to: "bob@laptop.1" },
			{ project: "website" },
		]) expect(await mail.open(wire, { ...scope, ...changed })).toBeUndefined();
	});

	test("never treats malformed, unauthenticated, or legacy bodies as text", async () => {
		const text = "work reply";
		const wire = await mail.seal(await mail.publicKey(), text, scope);
		expect(await mail.open(wire, scope)).toBe(text);
		const [version, enc, ct] = wire.split(".");
		const replacementPoint = await mail.publicKey();
		for (const bad of [
			text,
			`hpke2.${enc}.${ct}`,
			`${version}.${enc}.${ct}.`,
			`${version}.${enc}.${ct}\n`,
			`${version}.${enc}=.${ct}`,
			`${version}.${alias(enc)}.${ct}`,
			`${version}.${enc}.${alias(ct)}`,
			`${version}.${enc}.AA`,
			`${version}.${enc}.${tamper(ct)}`,
			`${version}.${replacementPoint}.${ct}`,
		]) expect(await mail.open(bad, scope)).toBeUndefined();
	});

	test("receiving after key loss does not provision or retain a previous key", async () => {
		const pin = await mail.publicKey();
		const wire = await mail.seal(pin, "reply", scope);
		expect(await mail.open(wire, scope)).toBe("reply");
		rmSync(file);
		expect(await mail.open(wire, scope)).toBeUndefined();
		expect(existsSync(file)).toBe(false);
		expect(await mail.publicKey()).not.toBe(pin);
		expect(await mail.open(wire, scope)).toBeUndefined();
	});

	test("refuses readable-by-others key files and does not follow a replacement symlink", async () => {
		const pin = await mail.publicKey();
		const wire = await mail.seal(pin, "reply", scope);
		chmodSync(file, 0o644);
		expect(await mail.open(wire, scope)).toBeUndefined();
		await expect(mail.publicKey()).rejects.toThrow();
		chmodSync(file, 0o600);
		const displaced = join(dir, "displaced");
		renameSync(file, displaced);
		symlinkSync(displaced, file);
		expect(await mail.open(wire, scope)).toBeUndefined();
		await expect(mail.publicKey()).rejects.toThrow();
	});

	test("concurrent provisioning agrees on one persistent, owner-only key", async () => {
		const pins = await Promise.all(Array.from({ length: 8 }, () => new SealedMail(dir, relay).publicKey()));
		const restart = new SealedMail(dir, relay);
		const pin = await restart.publicKey();
		expect(pins).toEqual(Array(8).fill(pin));
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["peer-mail.key"]);
		const wire = await mail.seal(pin, "after restart", scope);
		expect(await restart.open(wire, scope)).toBe("after restart");
	});
});
