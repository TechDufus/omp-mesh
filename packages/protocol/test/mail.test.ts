import { describe, expect, test } from "bun:test";
import { createECDH, sign } from "node:crypto";
import { BadFrame, generateKey, parseClientFrame, parseRelayFrame, peerRecipients, verifyStatement } from "../src";

const id = Bun.randomUUIDv7();
const point = createECDH("prime256v1").generateKeys().toString("base64url");

describe("project mail frames", () => {
	const relay = generateKey().publicKey;
	const signing = generateKey();
	const key = signing.publicKey;
	const signed = JSON.stringify(["omp-mesh/1", "mail-device", relay, "alice", id, "desk", key, point]);
	const mail = { encryption_key: point, sig: sign(null, Buffer.from(signed), signing.privateKey).toString("base64url") };
	const device = { id, name: "desk", key, certs: [], ...mail };
	const directory = { t: "mail_directory", project: "web-app", member: "alice", revision: 1, devices: [device] };
	const hello = { t: "hello", device: id, instance: Bun.randomUUIDv7(), agent_key: key, projects: ["web-app"], opened: true, sig: "A".repeat(86) };

	test("a binding advertised separately from hello verifies under its directory identity", () => {
		const frame = parseClientFrame(JSON.stringify({ ...hello, mail, mail_projects: ["web-app"] }));
		expect(frame).toMatchObject({ mail, mail_projects: ["web-app"] });
		const snapshot = parseRelayFrame(JSON.stringify(directory));
		if (snapshot.t !== "mail_directory") throw new Error("Expected a mail directory");
		const entry = snapshot.devices[0];
		expect(verifyStatement(entry.key, ["mail-device", relay, snapshot.member, entry.id, entry.name, entry.key, entry.encryption_key], entry.sig)).toBe(true);
		expect(verifyStatement(entry.key, ["mail-device", relay, "bob", entry.id, entry.name, entry.key, entry.encryption_key], entry.sig)).toBe(false);
	});

	test("a canonical encoding of the off-curve point (0, 0) cannot become a device binding", () => {
		const invalid = Buffer.alloc(65);
		invalid[0] = 4;
		const encryption_key = invalid.toString("base64url");
		expect(() => parseClientFrame(JSON.stringify({ ...hello, mail: { ...mail, encryption_key } }))).toThrow(BadFrame);
		expect(() => parseRelayFrame(JSON.stringify({ ...directory, devices: [{ ...device, encryption_key }] }))).toThrow(BadFrame);
	});

	test("legacy hello needs no binding; updates may narrow delivery but cannot add an unserved project", () => {
		expect(parseClientFrame(JSON.stringify(hello))).toMatchObject(hello);
		for (const frame of [{ ...hello, mail }, { t: "projects", names: ["web-app"] }]) {
			const parse = (mail_projects: string[]) => parseClientFrame(JSON.stringify({ ...frame, mail_projects }));
			expect(parse([])).toMatchObject({ mail_projects: [] });
			expect(() => parse(["web-app", "other"])).toThrow(BadFrame);
			expect(() => parse(Array(65).fill("web-app"))).toThrow(BadFrame);
		}
	});

	test("an unavailable directory is distinct from a complete empty revision and cannot supply keys", () => {
		const parse = (change: object) => parseRelayFrame(JSON.stringify({ ...directory, ...change }));
		expect(parse({ devices: [], unavailable: true })).toMatchObject({ unavailable: true, devices: [] });
		expect(parse({ devices: [] })).toMatchObject({ revision: 1, devices: [] });
		for (const change of [{ revision: 0 }, { revision: undefined }, { unavailable: false }, { unavailable: true }, { devices: Array(65).fill(device) }, { devices: [{ ...device, encryption_key: key }] }, { devices: [{ ...device, certs: Array(65).fill({ by: key, sig: mail.sig }) }] }]) {
			expect(() => parse(change)).toThrow(BadFrame);
		}
	});
});

describe("sealed routing header", () => {
	const encode = (text: string) => Buffer.from(text).toString("base64url");
	const bytes = (n: number) => Buffer.alloc(n).toString("base64url");
	const wrap = `hpke1.${point}.${bytes(59)}`;
	const payload = bytes(29);
	const wire = (pairs: unknown) => `hpke2.${encode(JSON.stringify(pairs))}.${payload}`;
	const pair = [id, wrap];

	test("only distinct device ids are routable, in the order sent", () => {
		const ids = Array.from({ length: 64 }, () => Bun.randomUUIDv7());
		const pairs = ids.map(device => [device, wrap]);
		expect(peerRecipients(wire(pairs))).toEqual(ids);
		for (const invalid of [[], [pair, ...pairs], [pair, pair], [["alice@desk.1", wrap]], [[id, wrap, "extra"]], [pair, null], { [id]: wrap }]) {
			expect(peerRecipients(wire(invalid))).toBeUndefined();
		}
	});

	test("malformed wraps invalidate the entire header, even after a valid recipient", () => {
		const other = Bun.randomUUIDv7();
		for (const bad of ["plaintext", `${wrap}.`, `hpke1.${bytes(65)}.${bytes(59)}`, `hpke1.${point}.${bytes(58)}`, `hpke1.${point}.${bytes(60)}`, `${wrap.slice(0, -1)}B`]) {
			expect(peerRecipients(wire([pair, [other, bad]]))).toBeUndefined();
		}
	});

	test("rejects legacy, noncanonical, empty, truncated and oversized bodies", () => {
		const header = encode(JSON.stringify([pair]));
		expect(peerRecipients(`hpke2.${header}.${payload}`)).toEqual([id]);
		for (const bad of [wrap, "plaintext", `${wire([pair])}.`, `hpke2.${header}=.${payload}`, `hpke2.${encode("[")}.${payload}`, `hpke2.${encode(` ${JSON.stringify([pair])}`)}.${payload}`]) {
			expect(peerRecipients(bad)).toBeUndefined();
		}
		for (const bad of ["", bytes(28), `${payload}=`, `${payload.slice(0, -1)}B`, bytes(25_000)]) {
			expect(peerRecipients(`hpke2.${header}.${bad}`)).toBeUndefined();
		}
	});
});
