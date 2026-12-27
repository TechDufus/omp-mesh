import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { generateKey, type KeyPair, type MailDevice, type RelayFrameOf, signStatement } from "@omp-mesh/protocol";
import { registerCommands } from "../src/commands";
import type { Mesh } from "../src/mesh";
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

	test("learns an endorsed successor only when its predecessor first disappears", () => {
		const a = generateKey();
		const b = generateKey();
		const old = device("desk", a);
		const replacement = device("laptop", b);
		const extra = device("tablet");
		const late = device("spare");
		endorse(a, replacement);
		endorse(b, extra);
		endorse(a, late);
		const before = open();
		before.update(frame(1, old));
		before.clear();

		const after = open();
		after.update({ ...frame(2), unavailable: true });
		after.update(frame(3, extra, replacement));
		expect(after.devices(project, member)).toEqual([extra, replacement]);
		expect(after.sender(project, member, old.id, "bob@desk.1")).toBeUndefined();
		expect(after.sender(project, member, replacement.id, "bob@laptop.1")).toBe(b.publicKey);
		after.clear();

		const restarted = open();
		restarted.update(frame(2, old, late));
		expect(restarted.members(project)).toEqual([]);
		restarted.update(frame(4, old, late, replacement));
		expect(restarted.devices(project, member)).toEqual([replacement]);
	});

	test("a disappeared key cannot endorse a successor on a later snapshot, even after an invalid handoff", () => {
		const signer = generateKey();
		const peers = open();
		const first = device("desk", signer);
		const successor = device("laptop");
		endorse(signer, successor);
		peers.update(frame(1, first));
		peers.update(frame(2, { ...successor, name: "tampered" }));
		expect(peers.members(project)).toEqual([]);
		peers.update(frame(3, successor));
		expect(peers.members(project)).toEqual([]);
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
		const successor = device("tablet");
		endorse(signer, successor);
		peers.update(frame(2, successor)); // The manual pin has never announced its own binding.
		expect(peers.members(project)).toEqual([]);
		peers.clear();
		settings(dir, undefined);
		const restarted = open();
		restarted.update({ ...frame(3, other, first), project: "api" });
		expect(restarted.devices("api", member)).toEqual([first]);
		restarted.update(frame(4, other));
		expect(restarted.members(project)).toEqual([]);
	});

	test("recovery requires a known member, exact current keys and a person's confirmation", async () => {
		const peers = open();
		const old = device("desk");
		const replacement = device("desk");
		const stranger = device("other");
		const args = `recover bob ${replacement.key} ${replacement.encryption_key}`;
		let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
		const pi = { registerCommand: (_name: string, options: { handler: typeof handler }) => (handler = options.handler) };
		const mesh = { root: dir, store: { label: "mesh.example.org" }, recoveryDirectory: () => peers };
		registerCommands(pi as unknown as ExtensionAPI, mesh as unknown as Mesh);
		const questions: string[] = [];
		const errors: string[] = [];
		let agree = false;
		const ui = {
			confirm: async (title: string, message: string) => {
				questions.push(`${title}\n${message}`);
				return agree;
			},
			notify: (text: string, kind: string) => {
				if (kind === "error") errors.push(text);
			},
		};
		const ctx = { hasUI: true, ui } as unknown as ExtensionCommandContext;

		await handler(args, ctx);
		// An invalid first binding and a signed alternative do not establish a known identity.
		peers.update(frame(1, { ...stranger, name: "tampered" }, replacement));
		await handler(args, ctx);
		peers.update(frame(2, old));
		peers.update(frame(3, { ...replacement, name: "tampered" }));
		await handler(args, ctx);
		peers.update(frame(4, replacement, stranger));
		await handler(`recover carol ${replacement.key} ${replacement.encryption_key}`, ctx);
		await handler(`recover bob ${replacement.key} ${stranger.encryption_key}`, ctx);
		await handler(`recover bob ${stranger.key} ${replacement.encryption_key}`, ctx);
		await expect(handler(args, { ...ctx, hasUI: false })).rejects.toThrow(/person/);
		expect(questions).toEqual([]);
		expect(errors).toHaveLength(6);
		await handler(args, ctx);
		expect(questions).toHaveLength(1);
		for (const part of ["bob", "mesh.example.org", replacement.key, replacement.encryption_key]) expect(questions[0]).toContain(part);
		expect(peers.members(project)).toEqual([]);

		agree = true;
		await handler(args, ctx);
		expect(questions).toHaveLength(2);
		expect(peers.devices(project, member)).toEqual([replacement]);
		expect(peers.sender(project, member, old.id, "bob@desk.1")).toBeUndefined();
		expect(peers.sender(project, member, replacement.id, "bob@desk.1")).toBe(replacement.key);
		const restarted = open();
		restarted.update({ ...frame(4, replacement, stranger), project: "api" });
		expect(restarted.devices("api", member)).toEqual([replacement]);
		restarted.update(frame(5, old));
		expect(restarted.members(project)).toEqual([]);
		expect(() => restarted.prepareRecovery(member, old.key, old.encryption_key)).toThrow();
	});

	test("recovery cannot override live trust, stale access, a newer snapshot or another person's decision", () => {
		const peers = open();
		const other = open();
		const first = device("desk");
		const laptop = device("laptop");
		const tablet = device("tablet");
		const prepare = () => peers.prepareRecovery(member, laptop.key, laptop.encryption_key);
		peers.update(frame(1, first, laptop));
		expect(prepare).toThrow();
		peers.update(frame(2, laptop));
		const lostAccess = prepare();
		peers.remove(project, member);
		expect(lostAccess).toThrow();
		peers.update(frame(2, laptop));
		const stale = prepare();
		other.update(frame(3, laptop, tablet));
		expect(stale).toThrow();
		expect(prepare).toThrow();
		peers.update(frame(3, laptop, tablet));
		const superseded = prepare();
		other.prepareRecovery(member, tablet.key, tablet.encryption_key)();
		expect(superseded).toThrow();
		expect(peers.devices(project, member)).toEqual([tablet]);
		expect(other.devices(project, member)).toEqual([tablet]);
	});

	test("a recovery refreshes the same member's other conversations but not another relay or member", () => {
		const here = open();
		const other = open();
		const anotherRelay = generateKey().publicKey;
		const elsewhere = open(anotherRelay);
		const old = device("desk");
		const laptop = device("laptop");
		const signer = generateKey();
		const route = device("tablet", signer);
		const binding = (where: string, who: string) => ({
			...route, sig: signStatement(signer, ["mail-device", where, who, route.id, route.name, route.key, route.encryption_key]),
		});
		const carol = binding(relay, "carol");
		const bobElsewhere = binding(anotherRelay, member);
		here.update(frame(1, old));
		here.update(frame(2, laptop));
		other.update({ ...frame(2, laptop), project: "api" });
		other.update({ ...frame(2, carol), member: "carol" });
		elsewhere.update(frame(2, bobElsewhere));
		expect(other.unverified("api")).toEqual([member]);
		here.prepareRecovery(member, laptop.key, laptop.encryption_key)();
		expect(other.unverified("api")).toEqual([]);
		expect(other.devices("api", member)).toEqual([laptop]);
		expect(other.devices(project, "carol")).toEqual([carol]);
		expect(elsewhere.devices(project, member)).toEqual([bobElsewhere]);
	});

	test("an unavailable pin store never authorizes a first contact", () => {
		const peers = new PeerDirectory(join(dir, "missing"), relay, "alice");
		peers.update(frame(1, device("desk")));
		expect(peers.members(project)).toEqual([]);
		peers.clear();
	});
});
