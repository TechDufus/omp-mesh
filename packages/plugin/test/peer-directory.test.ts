import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey, type KeyPair, type MailDevice, type RelayFrameOf, signStatement } from "@omp-mesh/protocol";
import { PeerDirectory } from "../src/peer-directory";

const relay = generateKey().publicKey;
const project = "web-app";
const member = "bob";

function device(name: string, signer = generateKey(), id: string = crypto.randomUUID(), encryption_key = createECDH("prime256v1").generateKeys().toString("base64url")): MailDevice {
	const key = signer.publicKey;
	const sig = signStatement(signer, ["mail-device", relay, member, id, name, key, encryption_key]);
	return { id, name, key, encryption_key, sig, certs: [] };
}

function endorse(signer: KeyPair, device: MailDevice, who = member, where = relay) {
	device.certs.push({ by: signer.publicKey, sig: signStatement(signer, ["device", where, who, device.key]) });
}

function frame(revision: number, ...devices: MailDevice[]): RelayFrameOf<"mail_directory"> {
	return { t: "mail_directory", project, member, revision, devices };
}

describe("peer trust", () => {
	let dir: string;
	let handles: PeerDirectory[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mesh-peer-trust-"));
		handles = [];
	});
	afterEach(() => {
		for (const handle of handles) handle.clear();
		rmSync(dir, { recursive: true, force: true });
	});
	function open(key = relay) {
		const handle = new PeerDirectory(dir, key, "alice");
		handles.push(handle);
		return handle;
	}

	test("first contact requires the oldest device's exact signed binding, not the next plausible key", () => {
		const peers = open();
		const first = device("desk");
		const other = device("laptop");
		const offCurve = Buffer.alloc(65);
		offCurve[0] = 4;
		let revision = 0;
		for (const bad of [
			{ ...first, id: crypto.randomUUID() },
			{ ...first, name: "another" },
			{ ...first, key: generateKey().publicKey },
			{ ...first, encryption_key: device("another").encryption_key },
			device("desk", generateKey(), first.id, offCurve.toString("base64url")),
		]) {
			peers.update(frame(++revision, bad, other));
			expect(peers.members(project)).toEqual([]);
			expect(peers.unverified(project)).toEqual([member]);
		}
		peers.update({ ...frame(1, first), member: "carol" });
		expect(peers.devices(project, "carol")).toEqual([]);
		const elsewhere = open(generateKey().publicKey);
		elsewhere.update(frame(1, first));
		expect(elsewhere.members(project)).toEqual([]);
		peers.update(frame(++revision, first));
		expect(peers.members(project)).toEqual([member]);
		expect(peers.unverified(project)).toEqual(["carol"]);
		peers.remove(project, "carol");
		expect(peers.unverified(project)).toEqual([]);
		expect(peers.sender(project, member, first.id, "bob@desk.7")).toBe(first.key);
		for (const address of ["bob@web-app", "bob@desk.0", "bob@laptop.7", "carol@desk.7"]) {
			expect(peers.sender(project, member, first.id, address)).toBeUndefined();
		}
		expect(peers.sender(project, member, other.id, "bob@desk.7")).toBeUndefined();
		expect(peers.sender("api", member, first.id, "bob@desk.7")).toBeUndefined();
	});

	test("learns a chain in any order, never a disconnected cycle or another account's endorsement", () => {
		const peers = open();
		const [a, b, x, y] = [generateKey(), generateKey(), generateKey(), generateKey()];
		const first = device("desk", a);
		const middle = device("laptop", b);
		const last = device("tablet");
		const stranger = device("other", x);
		const partner = device("spare", y);
		endorse(a, middle);
		endorse(b, last);
		endorse(x, partner);
		endorse(y, stranger);
		endorse(a, stranger, "carol");
		endorse(a, stranger, member, generateKey().publicKey);
		stranger.certs.push({ by: a.publicKey, sig: partner.certs[0].sig });
		peers.update(frame(1, first, last, middle, stranger, partner));
		expect(peers.devices(project, member)).toEqual([first, last, middle]);
		peers.clear();
		expect(peers.members(project)).toEqual([]);
		// With both predecessors gone, the device already learned is still trusted on another project.
		const restarted = open();
		const survivor = { ...last, certs: [] };
		restarted.update({ ...frame(2, survivor), project: "api" });
		expect(restarted.devices("api", member)).toEqual([survivor]);
		const impostor = device("new");
		endorse(a, impostor);
		restarted.update(frame(3, first, survivor, impostor));
		expect(restarted.devices(project, member)).toEqual([survivor]);
		expect(restarted.sender(project, member, first.id, "bob@desk.1")).toBeUndefined();
	});

	test("live handles agree on one identity; stale snapshots cannot retire a new device or bring back one removed", () => {
		const left = open();
		const right = open();
		const signer = generateKey();
		const desk = device("desk", signer);
		const laptop = device("laptop");
		endorse(signer, laptop);
		left.update(frame(1, desk));
		right.update({ ...frame(1, device("other")), project: "api" });
		expect(right.members("api")).toEqual([]);
		right.update(frame(2, desk, laptop));
		left.update(frame(1, desk));
		expect(right.devices(project, member)).toEqual([desk, laptop]);
		left.update(frame(3, laptop));
		expect(right.sender(project, member, desk.id, "bob@desk.1")).toBeUndefined();
		right.update(frame(2, desk, laptop));
		expect(left.devices(project, member)).toEqual([laptop]);
		right.update(frame(4));
		expect(left.members(project)).toEqual([]);
		const restarted = open();
		restarted.update(frame(5, desk, laptop, device("replacement")));
		expect(restarted.members(project)).toEqual([]);
	});

	test("neither a changed sealing key nor a signed name or id substitution replaces a pin", () => {
		const peers = open();
		const signer = generateKey();
		const first = device("desk", signer);
		peers.update(frame(1, first));
		const restarted = open();
		let revision = 1;
		for (const changed of [
			device("desk", signer, first.id),
			device("spare", signer, first.id, first.encryption_key),
			device("desk", signer, crypto.randomUUID(), first.encryption_key),
			device("desk", generateKey(), first.id, first.encryption_key),
		]) {
			restarted.update(frame(++revision, changed));
			expect(restarted.devices(project, member)).toEqual([]);
		}
	});

	test("lost access and incomplete snapshots withdraw routes, not trust", () => {
		const peers = open();
		const first = device("desk");
		peers.update(frame(1, first));
		peers.update({ ...frame(1, first), project: "api" });
		peers.remove("api", member);
		expect(peers.members("api")).toEqual([]);
		expect(peers.members(project)).toEqual([member]);
		peers.update({ ...frame(2), unavailable: true });
		expect(peers.members(project)).toEqual([]);
		peers.update(frame(1, first));
		expect(peers.members(project)).toEqual([]);
		peers.update(frame(2, first));
		expect(peers.devices(project, member)).toEqual([first]);
		peers.update(frame(3, device("stranger")));
		expect(peers.members(project)).toEqual([]);
		expect(peers.unverified(project)).toEqual([member]);
		peers.remove(project, member);
		expect(peers.unverified(project)).toEqual([]);
	});

	test("the manual signing and sealing pins take precedence over directory order on upgrade", () => {
		const signer = generateKey();
		const first = device("desk", signer);
		const other = device("laptop");
		const pin = { project, member, key: first.key, encryptionKey: first.encryption_key };
		const settings = (folder: string, peerMail: unknown) => writeFileSync(join(folder, "relay.json"), JSON.stringify({ key: relay, member: "alice", peerMail }));
		for (const bad of [[pin, { ...pin, key: other.key }], [{ ...pin, project: null }], [{ ...pin, encryptionKey: other.encryption_key }], [null]]) {
			const folder = mkdtempSync(join(dir, "bad-"));
			settings(folder, bad);
			const peers = new PeerDirectory(folder, relay, "alice");
			handles.push(peers);
			peers.update(frame(1, other, first));
			expect(peers.members(project)).toEqual([]);
		}
		settings(dir, [pin]);
		const peers = open();
		peers.update(frame(1)); // The contact has not upgraded yet.
		peers.clear();
		settings(dir, undefined);
		const restarted = open();
		restarted.update({ ...frame(2, other, first), project: "api" });
		expect(restarted.devices("api", member)).toEqual([first]);
		restarted.update(frame(3, other));
		expect(restarted.members(project)).toEqual([]);
	});

	test("an unavailable pin store never authorizes a first contact", () => {
		const peers = new PeerDirectory(join(dir, "missing"), relay, "alice");
		peers.update(frame(1, device("desk")));
		expect(peers.members(project)).toEqual([]);
		peers.clear();
	});
});
