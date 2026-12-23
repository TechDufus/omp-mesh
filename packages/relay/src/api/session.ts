/** Signing in with the command line's link, and what a person sees and does about themselves. */
import { ApiError, type Me } from "@omp-mesh/api";
import { formatCode, MAX_OPEN_CODES, newSecret, sha256, DAY, HOUR } from "@omp-mesh/protocol";
import { anyMember, audit, codeById, createCode, deviceById, memberById } from "../store/directory";
import { type Ctx, FRESH_MS, found, type Handlers, record, repeated, signedIn } from "./context";
import { machinesWhere, removeMachine } from "./machines";
import { accessItems } from "./people";

export const SESSION_IDLE_MS = 12 * HOUR;
export const SESSION_MS = 7 * DAY;
export const LINK_MS = 60_000;

export interface SessionRow {
	hash: string;
	member_id: string;
	created_at: number;
	seen_at: number;
}

/** The session a cookie stands for, while its person may still use it. Use pushes the idle limit on. */
export function sessionOf(ctx: Pick<Ctx, "db" | "hub">, token: string): SessionRow | undefined {
	const now = ctx.hub.store.now();
	const row = ctx.db
		.query<SessionRow, [string]>(
			`SELECT s.hash, s.member_id, s.created_at, s.seen_at FROM sessions s JOIN members m ON m.id = s.member_id
			 WHERE s.hash = ? AND m.removed_at IS NULL AND m.suspended_at IS NULL`,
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

function me(ctx: Ctx, memberId: string, session: { created_at: number; seen_at: number }): Me {
	const member = found(memberById(ctx.db, memberId), "person");
	return {
		id: member.id,
		name: member.name,
		role: member.role,
		version: member.version,
		signed_in_at: session.created_at,
		expires_at: Math.min(session.created_at + SESSION_MS, session.seen_at + SESSION_IDLE_MS),
		fresh_until: session.created_at + FRESH_MS,
	};
}

export const session: Handlers<"session.open" | "session.close" | "me.get" | "me.access" | "me.machines" | "me.removeMachine" | "me.createCode"> = {
	"session.open": (ctx, { token }) => {
		const secret = newSecret();
		const opened = ctx.hub.store.tx(now => {
			ctx.db.query("DELETE FROM owner_links WHERE expires_at <= ?").run(now);
			ctx.db.query("DELETE FROM sessions WHERE seen_at <= ? OR created_at <= ?").run(now - SESSION_IDLE_MS, now - SESSION_MS);
			const link = ctx.db.query<{ member_id: string }, [string]>("DELETE FROM owner_links WHERE hash = ? RETURNING member_id").get(sha256(token));
			const member = link && anyMember(ctx.db, link.member_id);
			if (!member || member.role !== "owner" || member.removed_at !== null || member.suspended_at !== null) return undefined;
			const row = { hash: sha256(secret), member_id: member.id, created_at: now, seen_at: now };
			ctx.db.query("INSERT INTO sessions(hash, member_id, created_at, seen_at) VALUES(?, ?, ?, ?)").run(row.hash, row.member_id, now, now);
			audit(ctx.db, now, member.id, ctx.operation, member.name, { person: member.id, address: ctx.caller.kind === "stranger" ? ctx.caller.address : undefined });
			return row;
		});
		if (!opened) throw new ApiError("unauthorized", "this link was used, is older than a minute or is not an owner's; run `omp-mesh-relay console` for a new one");
		ctx.cookie = secret;
		return me(ctx, opened.member_id, opened);
	},

	"session.close": ctx => {
		const { session } = signedIn(ctx);
		ctx.db.query("DELETE FROM sessions WHERE hash = ?").run(session.hash);
		ctx.cookie = null;
		return {};
	},

	"me.get": ctx => {
		const { member, session } = signedIn(ctx);
		return me(ctx, member.id, session);
	},

	"me.access": ctx => ({ items: accessItems(ctx.db, signedIn(ctx).member.id) }),

	"me.machines": ctx => ({ items: machinesWhere(ctx, "d.member_id = ? AND d.revoked_at IS NULL", signedIn(ctx).member.id) }),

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
