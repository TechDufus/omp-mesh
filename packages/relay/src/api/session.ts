/** Signing in with the command line's link, and what a person sees and does about themselves. */
import type { Database } from "bun:sqlite";
import { ApiError, type BrowserSession, type Me } from "@omp-mesh/api";
import { formatCode, MAX_OPEN_CODES, newSecret, sha256, DAY, HOUR } from "@omp-mesh/protocol";
import { activeDevices, anyMember, audit, codeById, createCode, deviceById, hadDevice, memberById } from "../store/directory";
import { confirmedAt } from "../passkey/policy";
import { type Ctx, FRESH_MS, found, type Handlers, record, repeated, signedIn } from "./context";
import { machinesWhere, removeMachine } from "./machines";
import { accessItems, accountOf } from "./people";

export const SESSION_IDLE_MS = 12 * HOUR;
export const SESSION_MS = 7 * DAY;
export const LINK_MS = 60_000;

export interface SessionRow {
	hash: string;
	member_id: string;
	created_at: number;
	seen_at: number;
	via: BrowserSession["via"];
	/** When it was last confirmed with a passkey. */
	passkey_at: number | null;
}

/** Only the family: enough to tell one's browsers apart, and nothing that follows one around. */
function familyOf(userAgent: string | undefined): string {
	// In this order: Edge also says Chrome, and Chrome also says Safari.
	return /Edg/.test(userAgent ?? "") ? "Edge" : /Firefox\//.test(userAgent ?? "") ? "Firefox" : /Chrom(e|ium)\//.test(userAgent ?? "") ? "Chrome" : /Safari\//.test(userAgent ?? "") ? "Safari" : "Other";
}

/** A new session and its token, of which the database keeps the hash. Call inside the transaction that audits it. */
export function openSession(db: Database, memberId: string, now: number, via: BrowserSession["via"], userAgent: string | undefined): string {
	db.query("DELETE FROM sessions WHERE seen_at <= ? OR created_at <= ?").run(now - SESSION_IDLE_MS, now - SESSION_MS);
	const token = newSecret();
	db.query("INSERT INTO sessions(hash, id, member_id, created_at, seen_at, via, browser) VALUES(?, ?, ?, ?, ?, ?, ?)").run(sha256(token), crypto.randomUUID(), memberId, now, now, via, familyOf(userAgent));
	return token;
}

/** The session a cookie stands for, while its person may still use it. Use pushes the idle limit on. */
export function sessionOf(ctx: Pick<Ctx, "db" | "hub">, token: string): SessionRow | undefined {
	const now = ctx.hub.store.now();
	const row = ctx.db
		.query<SessionRow, [string]>(
			`SELECT s.hash, s.member_id, s.created_at, s.seen_at, s.via, s.passkey_at FROM sessions s JOIN members m ON m.id = s.member_id
			 WHERE s.hash = ? AND m.removed_at IS NULL AND m.suspended_at IS NULL AND m.lapsed_at IS NULL`,
		)
		.get(sha256(token));
	if (!row || now - row.seen_at >= SESSION_IDLE_MS || now - row.created_at >= SESSION_MS) return undefined;
	// Once a minute is enough to tell twelve idle hours, and spares a write for every request.
	if (now - row.seen_at >= 60_000) {
		ctx.db.query("UPDATE sessions SET seen_at = ? WHERE hash = ?").run(now, row.hash);
		row.seen_at = now;
	}
	return row;
}

export function me(ctx: Ctx, memberId: string, session: SessionRow): Me {
	const member = found(memberById(ctx.db, memberId), "person");
	const { passkeys } = ctx;
	const { rp } = passkeys;
	const registered = rp ? ctx.db.query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM passkeys WHERE member_id = ? AND rp_id = ?").get(member.id, rp.id)?.n : 0;
	const freshFrom = passkeys.freshFrom(session, member.role);
	return {
		id: member.id,
		name: member.name,
		role: member.role,
		rights: passkeys.rights(session, member.role),
		version: member.version,
		signed_in_at: session.created_at,
		expires_at: Math.min(session.created_at + SESSION_MS, session.seen_at + SESSION_IDLE_MS),
		fresh_until: freshFrom === 0 ? 0 : freshFrom + FRESH_MS,
		github: accountOf(ctx, member.id),
		passkeys: { required: passkeys.needed(member.role), confirmed: confirmedAt(session) !== undefined, registered: registered ?? 0, origin: rp?.origin },
	};
}

export const session: Handlers<
	"session.open" | "session.close" | "me.get" | "me.access" | "me.machines" | "me.removeMachine" | "me.createCode" | "me.sessions" | "me.endSession" | "me.endOtherSessions" | "sessions.endAll"
> = {
	"session.open": (ctx, { token }) => {
		const opened = ctx.hub.store.tx(now => {
			ctx.db.query("DELETE FROM owner_links WHERE expires_at <= ?").run(now);
			const link = ctx.db.query<{ member_id: string }, [string]>("DELETE FROM owner_links WHERE hash = ? RETURNING member_id").get(sha256(token));
			const member = link && anyMember(ctx.db, link.member_id);
			if (!member || member.role !== "owner" || member.removed_at !== null || member.suspended_at !== null || member.lapsed_at !== null) return undefined;
			audit(ctx.db, now, member.id, ctx.operation, member.name, { person: member.id, address: ctx.caller.kind === "stranger" ? ctx.caller.address : undefined });
			// The session this browser had is over: it may be under the plain cookie, and signing out of the new one must
			// not fall back to it.
			if (ctx.caller.kind === "person") ctx.db.query("DELETE FROM sessions WHERE hash = ?").run(ctx.caller.session.hash);
			return { member: member.id, secret: openSession(ctx.db, member.id, now, "link", ctx.userAgent), now };
		});
		if (!opened) throw new ApiError("unauthorized", "this link was used, is older than a minute or is not an owner's; run `omp-mesh-relay console` for a new one");
		ctx.cookie = opened.secret;
		return me(ctx, opened.member, { hash: sha256(opened.secret), member_id: opened.member, created_at: opened.now, seen_at: opened.now, via: "link", passkey_at: null });
	},

	"session.close": ctx => {
		const { session } = signedIn(ctx);
		ctx.db.query("DELETE FROM sessions WHERE hash = ?").run(session.hash);
		ctx.cookie = null;
		return {};
	},

	"me.sessions": ctx => {
		const { member, session } = signedIn(ctx);
		const now = ctx.hub.store.now();
		return {
			items: ctx.db
				.query<{ id: string; hash: string; created_at: number; seen_at: number; browser: string; via: BrowserSession["via"] }, [string, number, number]>(
					"SELECT id, hash, created_at, seen_at, browser, via FROM sessions WHERE member_id = ? AND seen_at > ? AND created_at > ? ORDER BY seen_at DESC, created_at DESC",
				)
				.all(member.id, now - SESSION_IDLE_MS, now - SESSION_MS)
				.map(({ hash, ...row }) => ({ ...row, current: hash === session.hash })),
		};
	},

	"me.endSession": (ctx, { session: id }) => {
		const { member, session } = signedIn(ctx);
		const ended = ctx.hub.store.tx(() => {
			const row = ctx.db.query<{ hash: string }, [string, string]>("DELETE FROM sessions WHERE id = ? AND member_id = ? RETURNING hash").get(id, member.id);
			if (row) record(ctx, member.name, member.id);
			return row;
		});
		if (!ended) throw new ApiError("not_found", "there is no such session of yours");
		if (ended.hash === session.hash) ctx.cookie = null;
		return {};
	},

	"me.endOtherSessions": ctx => {
		const { member, session } = signedIn(ctx);
		const ended = ctx.hub.store.tx(() => {
			const { changes } = ctx.db.query("DELETE FROM sessions WHERE member_id = ? AND hash <> ?").run(member.id, session.hash);
			record(ctx, member.name, member.id);
			return changes;
		});
		return { ended };
	},

	"sessions.endAll": ctx => {
		const keep = ctx.caller.kind === "person" ? ctx.caller.session.hash : "";
		const ended = ctx.hub.store.tx(() => {
			const { changes } = ctx.db.query("DELETE FROM sessions WHERE hash <> ?").run(keep);
			record(ctx, "everybody");
			return changes;
		});
		ctx.hub.log(`ended ${ended} sessions of everybody`);
		return { ended };
	},

	"me.get": ctx => {
		const { member, session } = signedIn(ctx);
		return me(ctx, member.id, session);
	},

	"me.access": ctx => ({ items: accessItems(ctx.db, signedIn(ctx).member.id) }),

	"me.machines": ctx => {
		const { id } = signedIn(ctx).member;
		return { items: machinesWhere(ctx, "d.member_id = ? AND d.revoked_at IS NULL", id), first: !hadDevice(ctx.db, id) };
	},

	"me.removeMachine": (ctx, { machine, keep_added }) => {
		const { member } = signedIn(ctx);
		const device = deviceById(ctx.db, machine);
		return removeMachine(ctx, found(device?.member_id === member.id ? device : undefined, "machine of yours"), keep_added);
	},

	"me.createCode": (ctx, { id }) => {
		const { member } = signedIn(ctx);
		const url = ctx.codeUrl;
		if (!url) throw new ApiError("conflict", "the relay does not know the address machines reach it at; start it with `--public-url`");
		const made = ctx.hub.store.tx(now => {
			if (repeated(ctx, id, {}, codeById(ctx.db, id) !== undefined)) return undefined;
			// It would join a machine that gets no messages and can send none, for good if no other is left to vouch for it.
			if (activeDevices(ctx.db, member.id).length > 0) throw new ApiError("conflict", "you have a machine here already: run `/mesh connect` in omp on it, and paste what it gives you into omp on the new one");
			if (hadDevice(ctx.db, member.id)) throw new ApiError("conflict", `a code from the console lets in only the first machine you ever had here; whoever runs the relay makes another with \`omp-mesh-relay invite --member ${member.name}\``);
			const open = ctx.db.query<{ n: number }, [string, number]>("SELECT count(*) AS n FROM enroll_codes WHERE member_id = ? AND device_id IS NULL AND expires_at > ?").get(member.id, now);
			if ((open?.n ?? 0) >= MAX_OPEN_CODES) throw new ApiError("rate_limited", "you have ten unused codes; they end ten minutes after they were made");
			const code = createCode(ctx.db, member.id, "session", now, id);
			record(ctx, member.name, member.id);
			return code;
		});
		if (made) ctx.hub.log(`made a join code for ${member.name}`);
		const expires_at = made?.expires_at ?? found(codeById(ctx.db, id), "code").expires_at;
		return { id, code: made && formatCode({ id, secret: made.secret, relayKey: ctx.hub.key.publicKey, url }), expires_at };
	},
};
