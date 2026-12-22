/** Which machines count as the person's own. The relay passes these lists on and must not be able to add to them. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey, type KeyPair, type MeshDevice, newSecret, signStatement, vouchMac } from "@omp-mesh/protocol";
import { RelayStore } from "../src/config";

const relay = generateKey();
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mesh-devices-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Machine {
	id: string;
	key: KeyPair;
	store: RelayStore;
}

function machine(name: string, joinedWith?: string): Machine {
	const key = generateKey();
	const id = Bun.randomUUIDv7();
	const store = RelayStore.create(
		join(root, name),
		{ key: relay.publicKey, url: "wss://mesh.example.org", member: "alice", device: id, deviceName: name, owners: [], checkouts: {}, trusted: [key.publicKey, ...(joinedWith ? [joinedWith] : [])], minted: {} },
		key,
	);
	return { id, key, store };
}

const listed = ({ id, key }: { id: string; key: KeyPair }, more: Partial<MeshDevice> = {}): MeshDevice => ({ id, name: "device", key: key.publicKey, certs: [], ...more });
const signs = (by: Machine, about: Machine) => {
	const { sig } = by.store.certify(about.key.publicKey);
	return { by: by.key.publicKey, sig };
};

describe("devices", () => {
	test("a machine that joined with a code made here is trusted once, and signed for", () => {
		const first = machine("first");
		const second = machine("second", first.key.publicKey);
		const [code, secret] = [Bun.randomUUIDv7(), newSecret()];
		first.store.update({ minted: { [code]: secret } });
		const vouch = { code, mac: vouchMac(secret, relay.publicKey, second.key.publicKey) };
		expect(first.store.learnDevices([listed(first), listed(second, { vouch, name: "second" })])).toEqual({ certify: [second.key.publicKey], added: ["second"] });
		expect(first.store.settings.trusted).toContain(second.key.publicKey);
		// The secret is used up: the relay cannot put another key in front of it later.
		const intruder = { id: Bun.randomUUIDv7(), key: generateKey() };
		first.store.learnDevices([listed(intruder, { vouch: { code, mac: vouchMac(secret, relay.publicKey, intruder.key.publicKey) } })]);
		expect(first.store.settings.trusted).not.toContain(intruder.key.publicKey);
	});

	test("a third machine is trusted through either of the others, in any order", () => {
		const first = machine("first");
		const second = machine("second", first.key.publicKey);
		const third = machine("third", second.key.publicKey);
		const all = [listed(third, { certs: [signs(second, third)] }), listed(second, { certs: [signs(first, second), signs(third, second)] }), listed(first, { certs: [signs(second, first)] })];
		first.store.learnDevices(all);
		third.store.learnDevices(all);
		expect(first.store.settings.trusted).toContain(third.key.publicKey);
		expect(third.store.settings.trusted).toContain(first.key.publicKey);
	});

	test("nothing the relay makes up is trusted", () => {
		const first = machine("first");
		const code = Bun.randomUUIDv7();
		first.store.update({ minted: { [code]: newSecret() } });
		const intruder = machine("intruder");
		const accomplice = machine("accomplice");
		first.store.learnDevices([
			listed(first),
			listed(intruder, {
				vouch: { code, mac: vouchMac(newSecret(), relay.publicKey, intruder.key.publicKey) },
				certs: [
					signs(accomplice, intruder),
					{ by: first.key.publicKey, sig: signStatement(relay, ["device", relay.publicKey, "alice", intruder.key.publicKey]) },
					// A real statement of the first machine, about somebody else's name.
					{ by: first.key.publicKey, sig: signStatement(first.key, ["device", relay.publicKey, "bob", intruder.key.publicKey]) },
				],
			}),
			listed(accomplice, { certs: [signs(intruder, accomplice)] }),
		]);
		expect(first.store.settings.trusted).toEqual([first.key.publicKey]);
	});

	test("a list of projects the relay did not sign changes nothing", () => {
		const first = machine("first");
		const payload = JSON.stringify({ version: 1, projects: [{ name: "web-app", remotes: ["github.com/acme/web-app"] }] });
		expect(first.store.setCatalog(payload, signStatement(generateKey(), ["catalog", relay.publicKey, payload]))).toBe(false);
		expect(first.store.setCatalog(payload, signStatement(relay, ["catalog", relay.publicKey, payload]))).toBe(true);
		// Listed, but its owner was never accepted on this machine.
		expect(first.store.scope().repos).toEqual({});
		expect(first.store.newOwners()).toEqual(["github.com/acme"]);
		first.store.update({ declined: ["github.com/acme"] });
		expect(first.store.newOwners()).toEqual([]);
	});
});
