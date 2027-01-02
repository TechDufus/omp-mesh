import { Database } from "bun:sqlite";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMemberName, isName, isSealingKey, type MailDevice, parseAddress, type RelayFrameOf, verifyStatement } from "@omp-mesh/protocol";
import { signedBinding } from "./sealed-mail";

type Directory = RelayFrameOf<"mail_directory">;
/** Manual pins predate signed device names and ids. Those are filled in exactly once. */
type Pin = Pick<MailDevice, "key" | "encryption_key"> & { id?: string; name?: string; revoked?: boolean };
type Snapshot = { version: number; devices: MailDevice[] };
type Active = Snapshot & { frame: Directory; verified: MailDevice[] };
type PreviousPins = Map<string, Pin | null>;

interface TrustStore {
	update(frame: Directory, verified: MailDevice[]): Snapshot | undefined;
	current(snapshot: Active): boolean;
	prepare(snapshot: Active, replacement: MailDevice): () => void;
	close(): void;
}

/** An existing out-of-band pin takes precedence over first use, even on a different shared project. */
function previousPins(dir: string, relay: string, ownMember: string): PreviousPins {
	const pins: PreviousPins = new Map();
	let settings;
	try {
		settings = JSON.parse(readFileSync(join(dir, "relay.json"), "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return pins;
		throw error;
	}
	if (settings.peerMail === undefined) return pins;
	if (settings.key !== relay || settings.member !== ownMember || !Array.isArray(settings.peerMail)) throw new Error("Invalid prior peer settings");
	for (const pin of settings.peerMail) {
		if (typeof pin?.member !== "string" || !isMemberName(pin.member)) throw new Error("Invalid prior peer identity");
		// Ambiguous settings never pick a key by order or silently fall back to first use.
		const valid = !pins.has(pin.member) && typeof pin.project === "string" && isName(pin.project) &&
			typeof pin.key === "string" && pin.key.length === 43 && Buffer.from(pin.key, "base64url").toString("base64url") === pin.key && isSealingKey(pin.encryptionKey);
		pins.set(pin.member, valid ? { key: pin.key, encryption_key: pin.encryptionKey } : null);
	}
	return pins;
}

/** A pin belongs to the member, not a project. Only currently listed, verified devices can receive mail. */
function learn(relay: string, frame: Directory, verified: MailDevice[], pins: Pin[], newer: boolean): MailDevice[] {
	const { member, devices } = frame;
	const trusted = new Set<string>();
	for (const pin of pins) {
		if (pin.revoked) continue;
		const device = devices.find(device => device.key === pin.key);
		if (!device) {
			// A manual contact may not have upgraded or announced its binding yet.
			if (newer && pin.id) {
				// A contact offline during handover gets one chance to follow the departing
				// key's signed endorsements. It is absent from verified and can never route.
				trusted.add(pin.key);
				pin.revoked = true;
			}
			continue;
		}
		if (device.encryption_key !== pin.encryption_key || !verified.includes(device)) continue;
		if (newer && !pin.id) {
			pin.id = device.id;
			pin.name = device.name;
		}
		if (device.id === pin.id && device.name === pin.name) trusted.add(pin.key);
	}
	if (!newer) return verified.filter(device => trusted.has(device.key));
	// Do not skip a bad first binding and pin the next device by accident.
	if (!pins.length && verified.includes(devices[0])) trusted.add(devices[0].key);
	const fresh = verified.filter(device => !pins.some(pin =>
		pin.key === device.key || pin.id === device.id || pin.name === device.name || pin.encryption_key === device.encryption_key,
	));
	// Set iteration visits the successors added along the way, independent of directory order.
	for (const by of trusted) {
		for (const { key, certs } of fresh) {
			if (!trusted.has(key) && certs.some(cert => cert.by === by && verifyStatement(by, ["device", relay, member, key], cert.sig))) trusted.add(key);
		}
	}
	for (const { id, name, key, encryption_key } of fresh) {
		if (trusted.has(key)) pins.push({ id, name, key, encryption_key });
	}
	return verified.filter(device => trusted.has(device.key));
}

function open(dir: string, relay: string, ownMember: string): TrustStore {
	const previous = previousPins(dir, relay, ownMember);
	const path = join(dir, "peer-trust.sqlite");
	const db = new Database(path);
	try {
		chmodSync(path, 0o600);
		db.run("PRAGMA busy_timeout = 2000");
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA synchronous = NORMAL");
		db.run(`CREATE TABLE IF NOT EXISTS peers (
			relay TEXT NOT NULL, member TEXT NOT NULL, revision INTEGER NOT NULL, complete INTEGER NOT NULL, pins TEXT NOT NULL, PRIMARY KEY(relay, member))`);
		if (previous.size) {
			const seed = db.query("INSERT OR IGNORE INTO peers (relay, member, revision, complete, pins) VALUES (?, ?, 0, 0, ?)");
			db.transaction(() => {
				for (const [member, pin] of previous) if (pin) seed.run(relay, member, JSON.stringify([pin]));
			}).immediate();
		}
		// Every write replaces the row. Its rowid changes even for a local recovery at the same relay revision.
		const read = db.query<{ version: number; revision: number; complete: number; pins: string }, [string, string]>(
			"SELECT rowid AS version, revision, complete, pins FROM peers WHERE relay = ? AND member = ?",
		);
		const version = db.query<{ version: number }, [string, string, number]>("SELECT rowid AS version FROM peers WHERE relay = ? AND member = ? AND revision = ? AND complete = 1");
		const put = db.query("INSERT OR REPLACE INTO peers (relay, member, revision, complete, pins) VALUES (?, ?, ?, ?, ?)");
		const replace = db.query(`INSERT OR REPLACE INTO peers (relay, member, revision, complete, pins)
			SELECT relay, member, revision, complete, ? FROM peers WHERE relay = ? AND member = ? AND rowid = ? AND revision = ?`);
		// Serialize the first-contact decision with later endorsements and withdrawals across omp processes.
		const update = db.transaction((frame: Directory, verified: MailDevice[]) => {
			const { member, revision } = frame;
			if (previous.get(member) === null) return { version: 0, devices: [] };
			const row = read.get(relay, member);
			if (frame.unavailable) {
				// A newer but incomplete directory invalidates older snapshots, without retiring any pins.
				if (!row || revision > row.revision) put.run(relay, member, revision, 0, row?.pins ?? "[]");
				return { version: 0, devices: [] };
			}
			if (row && row.revision > revision) return;
			const newer = row?.revision !== revision || !row.complete;
			const pins: Pin[] = row ? JSON.parse(row.pins) : [];
			const devices = learn(relay, frame, verified, pins, newer);
			const version = newer ? Number(put.run(relay, member, revision, 1, JSON.stringify(pins)).lastInsertRowid) : row.version;
			return { version, devices };
		}).immediate;

		function current(snapshot: Active): boolean {
			if (!snapshot.version) return false;
			const { member, revision } = snapshot.frame;
			const currentVersion = version.get(relay, member, revision);
			if (!currentVersion) return false;
			if (currentVersion.version === snapshot.version) return true;
			const row = read.get(relay, member);
			if (!row?.complete || row.revision !== revision) return false;
			// Another conversation recovered the contact. Recheck our own live bindings against its pins.
			snapshot.devices = learn(relay, snapshot.frame, snapshot.verified, JSON.parse(row.pins), false);
			snapshot.version = row.version;
			return true;
		}

		function prepare(snapshot: Active, { id, name, key, encryption_key }: MailDevice): () => void {
			const { member, revision } = snapshot.frame;
			const row = read.get(relay, member);
			if (!row?.complete || row.version !== snapshot.version || row.revision !== revision) throw new Error("the project directory changed; check the replacement again");
			const pins: Pin[] = JSON.parse(row.pins);
			if (!pins.length) throw new Error("there is no known identity to recover for this member");
			if (pins.some(pin => !pin.revoked && (pin.id || snapshot.frame.devices.some(device => device.key === pin.key)))) throw new Error("a known machine is still listed for this member");
			if (pins.some(pin => pin.id === id || pin.key === key || pin.encryption_key === encryption_key)) throw new Error("a replacement must have a new device id and new keys");
			// Keep the retired identities, including a manual pin whose binding never appeared.
			for (const pin of pins) pin.revoked = true;
			pins.push({ id, name, key, encryption_key });
			return () => {
				if (!replace.run(JSON.stringify(pins), relay, member, row.version, revision).changes) throw new Error("the project directory changed; check the replacement again");
			};
		}

		return { update, current, prepare, close: () => db.close() };
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Project access lasts only for the connection. Pins and retired identities survive disconnects. */
export class PeerDirectory {
	readonly #active = new Map<string, Map<string, Active>>();
	readonly #dir: string;
	readonly #relay: string;
	readonly #ownMember: string;
	#store?: TrustStore;

	constructor(dir: string, relayKey: string, ownMember: string) {
		this.#dir = dir;
		this.#relay = relayKey;
		this.#ownMember = ownMember;
	}

	update(frame: Directory): void {
		const { project, member, devices } = frame;
		if (member === this.#ownMember || !isMemberName(member) || !isName(project)) return;
		// There must be exactly one interpretation for a name, signing key, sealing key or route id.
		for (const field of ["id", "name", "key", "encryption_key"] as const) {
			if (new Set(devices.map(device => device[field])).size !== devices.length) {
				frame = { ...frame, devices: [], unavailable: true };
				break;
			}
		}
		let snapshot: Snapshot | undefined;
		let verified: MailDevice[] = [];
		try {
			this.#store ??= open(this.#dir, this.#relay, this.#ownMember);
			verified = frame.devices.filter(device => isSealingKey(device.encryption_key) && signedBinding(this.#relay, member, device));
			snapshot = this.#store.update(frame, verified);
			if (!snapshot) return;
		} catch (error) {
			// On transient lock contention, keep any existing valid snapshot rather than silently un-verifying a peer.
			const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
			if (code === "SQLITE_BUSY" && this.#active.get(project)?.has(member)) return;
			// An unreadable pin or a failed commit must never grant an in-memory exception.
			snapshot = { version: 0, devices: [] };
		}
		if (!devices.length) return this.remove(project, member);
		let peers = this.#active.get(project);
		if (!peers) this.#active.set(project, (peers = new Map()));
		peers.set(member, { ...snapshot, frame, verified });
	}

	/** Bind the person's approval to this exact live project snapshot, not just a member name. */
	prepareRecovery(member: string, signing: string, sealing: string): () => void {
		const store = this.#store;
		if (store) for (const [project, peers] of this.#active) {
			const snapshot = peers.get(member);
			if (!snapshot || !store.current(snapshot)) continue;
			const replacement = snapshot.verified.find(device => device.key === signing && device.encryption_key === sealing);
			if (!replacement) continue;
			const commit = store.prepare(snapshot, replacement);
			return () => {
				if (store !== this.#store || this.#active.get(project)?.get(member) !== snapshot) throw new Error("the project directory changed; check the replacement again");
				commit();
			};
		}
		throw new Error("no current signed machine matches both keys for this member on a shared project");
	}

	/** Include unverified entries when withdrawing access. */
	listed(project: string): Iterable<string> {
		return this.#active.get(project)?.keys() ?? [];
	}

	remove(project: string, member: string): void {
		this.#active.get(project)?.delete(member);
	}

	clear(): void {
		this.#active.clear();
		this.#store?.close();
		this.#store = undefined;
	}

	members(project: string): string[] {
		const peers = this.#active.get(project);
		return peers ? [...peers.keys()].filter(member => this.devices(project, member).length) : [];
	}

	unverified(project: string): string[] {
		const members: string[] = [];
		for (const [member, peer] of this.#active.get(project) ?? []) {
			if (!peer.version || peer.frame.devices.length !== this.devices(project, member).length) members.push(member);
		}
		return members;
	}

	devices(project: string, member: string): readonly MailDevice[] {
		const snapshot = this.#active.get(project)?.get(member);
		if (!snapshot) return [];
		try {
			// Another process or project may already have observed a revocation.
			return this.#store?.current(snapshot) ? snapshot.devices : [];
		} catch {
			return [];
		}
	}

	sender(project: string, member: string, deviceId: string, address: string): string | undefined {
		const from = parseAddress(address);
		if (from?.kind !== "conversation" || from.member !== member) return;
		return this.devices(project, member).find(device => device.id === deviceId && device.name === from.device)?.key;
	}
}
