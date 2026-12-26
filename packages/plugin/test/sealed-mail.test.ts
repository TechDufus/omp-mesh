import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { isSealingKey, SealedMail } from "../src/sealed-mail";

const relay = "relay-public-key";
const scope = { id: "00000000-0000-7000-8000-000000000001", from: "alice@laptop.1", to: "bob@web-app", project: "web-app" };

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
