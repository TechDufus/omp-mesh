import { expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { HOUR, type MailDevice, signStatement } from "@omp-mesh/protocol";
import { restoreBackup } from "../src/store/backup";
import { Mesh, type Peer } from "./harness";

async function connect(mesh: Mesh, member: string, name: string, signer?: Peer) {
	const device = await mesh.device(member, name, { vouched: false });
	const encryption_key = createECDH("prime256v1").generateKeys().toString("base64url");
	const sig = signStatement(device.key, ["mail-device", mesh.relay.relayKey, member, device.id, device.name, device.key.publicKey, encryption_key]);
	const options = { mail: { encryption_key, sig }, projects: ["web-app"], mail_projects: ["web-app"] };
	const peer = await mesh.open(device, options);
	if (signer) {
		const about = device.key.publicKey;
		signer.write({ t: "certify", about, sig: signStatement(signer.device.key, ["device", signer.relayKey, member, about]) });
		await peer.next("welcome", frame => frame.vouched);
	}
	return { peer, options, binding: { id: device.id, key: device.key.publicKey, ...options.mail } };
}

// Enrollment and vouching can publish intermediate snapshots. Drain through the
// completed change so an earlier snapshot cannot masquerade as a later revoke.
async function directory(reader: Peer, member: string, ...devices: { binding: Pick<MailDevice, "id" | "key" | "encryption_key" | "sig"> }[]) {
	const frames = await reader.drain("mail_directory");
	const frame = frames.findLast(f => f.project === "web-app" && f.member === member);
	if (!frame) throw new Error(`No web-app directory update for ${member}`);
	expect(frame.devices.map(({ id, key, encryption_key, sig }) => ({ id, key, encryption_key, sig }))).toEqual(devices.map(d => d.binding));
	return frame;
}

test("restored mail directories advance past changes seen after backup, even if the clock goes back", async () => {
	const mesh = await Mesh.team();
	try {
		const alice = await connect(mesh, "alice", "laptop");
		const bob = await connect(mesh, "bob", "laptop");
		const originalBob = await directory(alice.peer, "bob", bob);
		const originalAlice = await directory(bob.peer, "alice", alice);
		const lost = await connect(mesh, "alice", "desk", alice.peer);
		const added = await directory(bob.peer, "alice", alice, lost);
		expect(added.revision).toBeGreaterThan(originalAlice.revision);
		const file = join(mesh.dir, "backup.db");
		await mesh.admin({ cmd: "backup", file });

		// Two new bindings in one millisecond. Neither will be in the restored database.
		mesh.advance(HOUR);
		const desk = await connect(mesh, "bob", "desk", bob.peer);
		const first = await directory(alice.peer, "bob", bob, desk);
		expect(first.revision).toBeGreaterThan(originalBob.revision);
		const tablet = await connect(mesh, "bob", "tablet", bob.peer);
		const latest = await directory(alice.peer, "bob", bob, desk, tablet);
		expect(latest.revision).toBeGreaterThan(first.revision);
		await mesh.admin({ cmd: "revoke", member: "alice", device: lost.peer.device.name });
		const removed = await directory(bob.peer, "alice", alice);
		expect(removed.revision).toBeGreaterThan(added.revision);
		expect(removed.devices).toEqual(originalAlice.devices);

		// The same backup can be restored again after clients saw the first restore.
		mesh.time -= 2 * HOUR;
		let seen = Math.max(latest.revision, removed.revision);
		for (let restore = 0; restore < 2; restore++) {
			await mesh.relay.stop();
			for (const suffix of ["", "-wal", "-shm"]) rmSync(join(mesh.dir, `relay.db${suffix}`), { force: true });
			restoreBackup(mesh.dir, file);
			await mesh.boot();
			const reader = await mesh.reopen(alice.peer, alice.options);
			const survivor = await mesh.reopen(bob.peer, bob.options);
			// Even the first snapshot on a fresh connection must be safe to pin.
			let highest = seen;
			for (const [peer, original] of [[reader, originalBob], [survivor, originalAlice]] as const) {
				const frames = (await peer.drain("mail_directory")).filter(f => f.project === original.project && f.member === original.member);
				expect(frames.length).toBeGreaterThan(0);
				let previous = seen;
				for (const frame of frames) {
					expect(frame.devices).toEqual(original.devices);
					expect(frame.revision).toBeGreaterThan(previous);
					previous = frame.revision;
				}
				highest = Math.max(highest, previous);
			}
			seen = highest;
		}
	} finally {
		await mesh.stop();
	}
});
