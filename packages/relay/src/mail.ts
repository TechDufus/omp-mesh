import type { Database } from "bun:sqlite";
import { type MailDevice, MAX_FRAME_BYTES, type RelayFrameOf } from "@omp-mesh/protocol";
import type { Conversation, Hub } from "./hub";
import type { Candidate } from "./store/deliveries";

/** Only a connection with an authenticated binding understands directory frames. */
export interface MailSession {
	projects: readonly string[];
	/** The full snapshots sent on this connection, by project name and member id. */
	directory: Map<string, Map<string, RelayFrameOf<"mail_directory">>>;
}

/** Same ordering across processes, even when several device changes happened in one millisecond. */
export function changedMail(db: Database, memberId: string, now: number): void {
	db.query("UPDATE members SET mail_revision = max(mail_revision + 1, ?) WHERE id = ?").run(now, memberId);
}

function devices(db: Database, memberId: string): MailDevice[] {
	const rows = db
		.query<Omit<MailDevice, "certs">, [string]>(
			`SELECT id, name, key, mail_key AS encryption_key, mail_sig AS sig FROM devices
			 WHERE member_id = ? AND vouched = 1 AND revoked_at IS NULL AND mail_key IS NOT NULL ORDER BY created_at, rowid LIMIT 65`,
		)
		.all(memberId);
	// A planned departure preserves endorsements made before leaving, never the departed route.
	const certs = db.query<MailDevice["certs"][number], [string, string]>(
		`SELECT c.by_key AS by, c.sig FROM device_certs c JOIN devices d ON d.key = c.by_key
		 WHERE c.device_id = ? AND d.member_id = ? AND d.vouched = 1
		 AND (d.revoked_at IS NULL OR (d.revoked_why = 'left' AND c.created_at <= d.revoked_at))
		 ORDER BY c.created_at, c.by_key LIMIT 65`,
	);
	return rows.map(row => ({ ...row, certs: certs.all(row.id, memberId) }));
}

/** A partial directory could look like a revocation, or make the wrong device a first contact. */
function directory(project: string, member: string, revision: number, devices: MailDevice[]): RelayFrameOf<"mail_directory"> {
	const frame = { t: "mail_directory" as const, project, member, revision, devices };
	if (devices.length > 64 || devices.some(d => d.certs.length > 64) || Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) {
		return { ...frame, devices: [], unavailable: true };
	}
	return frame;
}

/** Refresh before presence or routing, not on their timer. Never send an old reader a new frame. */
export function syncMail(hub: Hub, only?: Conversation): void {
	const db = hub.store.db;
	type Peer = { id: string; name: string; revision: number };
	const members = new Map<string, Map<string, Peer>>();
	const snapshots = new Map<string, RelayFrameOf<"mail_directory">>();
	for (const c of only ? [only] : hub.live.values()) {
		if (!c.conn || !c.mail || !c.vouched) continue;
		const seen = c.mail.directory;
		for (const project of c.joined) {
			let peers = members.get(project);
			if (!peers) {
				const list = db
					.query<Peer, [string]>(
						`SELECT m.id, m.name, m.mail_revision AS revision FROM access a JOIN members m ON m.id = a.member_id
						 JOIN projects p ON p.id = a.project_id WHERE p.name = ? ORDER BY m.name`,
					)
					.all(project);
				peers = new Map(list.map(peer => [peer.id, peer]));
				members.set(project, peers);
			}
			let sent = seen.get(project);
			if (!sent) seen.set(project, (sent = new Map()));
			for (const peer of peers.values()) {
				if (peer.id === c.memberId || sent.get(peer.id)?.revision === peer.revision) continue;
				const key = `${project} ${peer.id}`;
				let frame = snapshots.get(key);
				if (!frame) snapshots.set(key, (frame = directory(project, peer.name, peer.revision, devices(db, peer.id))));
				hub.send(c.conn, frame);
				sent.set(peer.id, frame);
			}
		}
		for (const [project, sent] of seen) {
			const peers = c.joined.includes(project) ? members.get(project) : undefined;
			for (const [id, frame] of sent) {
				if (peers?.has(id)) continue;
				hub.send(c.conn, { ...frame, devices: [], unavailable: true });
				sent.delete(id);
			}
			if (!peers) seen.delete(project);
		}
	}
}

/** A preview needs the addressed, verified device and project, but does not need an idle agent. */
export function addressedMail(row: Candidate, c: Conversation): boolean {
	if (!row.mail_to || !c.inbox || !c.mail || !c.vouched || c.private || !row.project || !c.mail.projects.includes(row.project)) return false;
	if (row.to_member !== c.memberId || (row.want_agent && row.want_agent !== c.agentId) || !row.mail_to.includes(`"${c.deviceId}"`)) return false;
	const sender = c.mail.directory.get(row.project)?.get(row.from_member);
	return !!sender?.devices.some(d => d.id === row.from_device);
}

/** The same check on first offer, every retry and take. No other conversation can inherit an exact address. */
export function receivesMail(row: Candidate, c: Conversation): boolean {
	if (row.mail_to === null) return row.from_member === c.memberId || c.legacy;
	return c.state === "idle" && addressedMail(row, c);
}
