/** Passkeys as operations: confirming with one, registering and removing them, and the code that allows a first one. */
import { ApiError, type Passkey } from "@omp-mesh/api";
import { MINUTE, newSecret, sha256 } from "@omp-mesh/protocol";
import { CEREMONY_MS, confirmedAt, type RelyingParty } from "../passkey/policy";
import { type Algorithm, ALGORITHMS, decode, type NewCredential, PasskeyRefused, type PublicKey, verifyAssertion, verifyRegistration } from "../passkey/webauthn";
import { anyMember } from "../store/directory";
import { type Ctx, FRESH_MS, found, type Handlers, passkeyRequired, present, record, repeated, signedIn } from "./context";
import { me, type SessionRow } from "./session";

/** More than anybody has devices and password managers. */
const MAX_PASSKEYS = 10;
const CODE_MS = 15 * MINUTE;

interface Row {
	id: string;
	rp_id: string;
	credential_id: string;
	alg: Algorithm;
	public_key: string;
	sign_count: number;
	backup_eligible: number;
	transports: string;
	name: string;
	created_at: number;
	used_at: number | null;
}

const PASSKEY = "SELECT id, rp_id, credential_id, alg, public_key, sign_count, backup_eligible, transports, name, created_at, used_at FROM passkeys";

const allOf = (ctx: Ctx, member: string): Row[] => ctx.db.query<Row, [string]>(`${PASSKEY} WHERE member_id = ? ORDER BY created_at, name, id`).all(member);

const view = (ctx: Ctx, row: Row): Passkey => ({
	id: row.id,
	name: row.name,
	created_at: row.created_at,
	used_at: row.used_at ?? undefined,
	synced: row.backup_eligible === 1,
	rp_id: row.rp_id,
	here: row.rp_id === ctx.passkeys.rp?.id,
});

function relyingParty(ctx: Ctx): RelyingParty {
	const { rp } = ctx.passkeys;
	if (!rp) throw new ApiError("conflict", "this relay has no address passkeys work at; start it with `--public-url https://…`");
	return rp;
}

const allowed = (rows: readonly Row[]) => rows.map(row => ({ id: row.credential_id, transports: JSON.parse(row.transports) as string[] }));

/** Refuses a ceremony and notes it, within the bound on what anybody can make the audit log hold. */
function refused(ctx: Ctx, action: "session.passkey" | "me.registerPasskey", why: string): ApiError {
	const { member } = signedIn(ctx);
	ctx.hub.refusedSignIn(member.id, action, why, { person: member.id, address: ctx.caller.kind === "person" ? ctx.caller.address : undefined });
	return new ApiError("passkey_refused", why);
}

/** The session is confirmed from now, under a new cookie, so that whoever copied the old one gets nothing. */
function elevate(ctx: Ctx, session: SessionRow, now: number): SessionRow {
	const token = newSecret();
	const raised = { ...session, hash: sha256(token), passkey_at: now };
	const { changes } = ctx.db.query("UPDATE sessions SET hash = ?, passkey_at = ? WHERE hash = ?").run(raised.hash, now, session.hash);
	if (changes === 0) throw new ApiError("unauthorized", "your session ended meanwhile; sign in again");
	ctx.cookie = token;
	return raised;
}

/**
 * Who may register one: an owner or admin who confirmed within 15 minutes, by a passkey or the command line's link; or,
 * for their first, with the code an owner made for them. A sign-in with GitHub alone never does. Answers the hash of
 * the code, where it is what allows it.
 */
function mayRegister(ctx: Ctx, code: string | undefined): string | undefined {
	const { member, session, held } = signedIn(ctx);
	if (held === "member") throw new ApiError("forbidden", "only owners and admins have passkeys");
	const { id } = relyingParty(ctx);
	const now = ctx.hub.store.now();
	const rows = allOf(ctx, member.id);
	if (rows.filter(row => row.rp_id === id).length >= MAX_PASSKEYS) throw new ApiError("conflict", `you have ${MAX_PASSKEYS} passkeys; remove one first`);
	const at = confirmedAt(session);
	if (at !== undefined && now - at < FRESH_MS) return undefined;
	const has = rows.some(row => row.rp_id === id);
	if (has || code === undefined) {
		throw at === undefined ? passkeyRequired(ctx) : new ApiError("fresh_sign_in", "confirm with your passkey again, then add another");
	}
	const hash = sha256(code);
	const open = ctx.db.query("SELECT 1 FROM passkey_codes WHERE member_id = ? AND hash = ? AND expires_at > ?").get(member.id, hash, now);
	if (!open) throw refused(ctx, "me.registerPasskey", "that code is not one made for you, was used, or is older than 15 minutes");
	return hash;
}

export const passkeys: Handlers<
	| "session.passkeyOptions"
	| "session.passkey"
	| "me.passkeys"
	| "me.passkeyOptions"
	| "me.registerPasskey"
	| "me.removePasskey"
	| "people.passkeys"
	| "people.createPasskeyCode"
	| "people.removePasskey"
> = {
	"session.passkeyOptions": ctx => {
		const { member, session } = signedIn(ctx);
		const { id } = relyingParty(ctx);
		const rows = allOf(ctx, member.id).filter(row => row.rp_id === id);
		if (rows.length === 0) throw new ApiError("not_found", "you have no passkey for this address");
		return { challenge: ctx.passkeys.challenge(session, "confirm", ctx.hub.store.now()), rp_id: id, allow: allowed(rows), timeout_ms: CEREMONY_MS };
	},

	"session.passkey": async (ctx, given) => {
		const { member, session } = signedIn(ctx);
		const { id, origin } = relyingParty(ctx);
		const challenge = ctx.passkeys.take(session, "confirm", ctx.hub.store.now());
		if (challenge === undefined) throw refused(ctx, "session.passkey", "that took too long or was used already; try again");
		// Steps 5 and 6 (§7.2): one of this person's, for this address.
		const row = ctx.db.query<Row, [string, string, string]>(`${PASSKEY} WHERE credential_id = ? AND member_id = ? AND rp_id = ?`).get(given.credential_id, member.id, id);
		if (!row) throw refused(ctx, "session.passkey", "that passkey is not one of yours here");
		let signCount: number;
		try {
			if (given.user_handle !== undefined && decode(given.user_handle).toString() !== member.id) throw new PasskeyRefused("the passkey names another person");
			const publicKey: PublicKey = { alg: row.alg, jwk: JSON.parse(row.public_key) };
			const stored = { publicKey, signCount: row.sign_count, backupEligible: row.backup_eligible === 1 };
			({ signCount } = await verifyAssertion({ challenge, origin, rpId: id }, stored, given));
		} catch (error) {
			if (error instanceof PasskeyRefused) throw refused(ctx, "session.passkey", error.message);
			throw error;
		}
		const raised = ctx.hub.store.tx(now => {
			// Removed, or counted on, while the signature was checked.
			const { changes } = ctx.db.query("UPDATE passkeys SET sign_count = ?, used_at = ? WHERE id = ? AND sign_count = ?").run(signCount, now, row.id, row.sign_count);
			if (changes === 0) throw new ApiError("passkey_refused", "the passkey changed while it was being checked; try again");
			record(ctx, row.name, member.id);
			return elevate(ctx, session, now);
		});
		return me(ctx, member.id, raised);
	},

	"me.passkeys": ctx => ({ items: allOf(ctx, signedIn(ctx).member.id).map(row => view(ctx, row)) }),

	"me.passkeyOptions": (ctx, { code }) => {
		const { member, session } = signedIn(ctx);
		mayRegister(ctx, code);
		const { id } = relyingParty(ctx);
		return {
			challenge: ctx.passkeys.challenge(session, "register", ctx.hub.store.now()),
			rp: { id, name: "omp-mesh" },
			// The handle is the person's id, which says nothing about them.
			user: { id: Buffer.from(member.id).toString("base64url"), name: member.name, display_name: member.name },
			algorithms: [...ALGORITHMS],
			exclude: allowed(allOf(ctx, member.id).filter(row => row.rp_id === id)),
			timeout_ms: CEREMONY_MS,
		};
	},

	"me.registerPasskey": async (ctx, given) => {
		const { member, session } = signedIn(ctx);
		mayRegister(ctx, given.code);
		const { id, origin } = relyingParty(ctx);
		const challenge = ctx.passkeys.take(session, "register", ctx.hub.store.now());
		if (challenge === undefined) throw refused(ctx, "me.registerPasskey", "that took too long or was used already; try again");
		let made: NewCredential;
		try {
			made = await verifyRegistration({ challenge, origin, rpId: id }, given);
		} catch (error) {
			if (error instanceof PasskeyRefused) throw refused(ctx, "me.registerPasskey", error.message);
			throw error;
		}
		const raised = ctx.hub.store.tx(now => {
			// Asked again: a code may have been used, or a passkey added, while the answer was checked.
			const code = mayRegister(ctx, given.code);
			if (code !== undefined && ctx.db.query("DELETE FROM passkey_codes WHERE member_id = ? AND hash = ?").run(member.id, code).changes === 0) {
				throw new ApiError("passkey_refused", "that code was used meanwhile");
			}
			// Step 26 (§7.1): nobody's yet.
			if (ctx.db.query("SELECT 1 FROM passkeys WHERE credential_id = ?").get(given.credential_id)) {
				throw new ApiError("passkey_refused", "that passkey is registered already");
			}
			ctx.db
				.query("INSERT INTO passkeys(id, member_id, rp_id, credential_id, alg, public_key, sign_count, backup_eligible, transports, name, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(crypto.randomUUID(), member.id, id, given.credential_id, made.publicKey.alg, JSON.stringify(made.publicKey.jwk), made.signCount, Number(made.backupEligible), JSON.stringify(given.transports), given.name, now);
			ctx.db.query("DELETE FROM passkey_codes WHERE member_id = ?").run(member.id);
			record(ctx, given.name, member.id);
			return elevate(ctx, session, now);
		});
		ctx.hub.log(`${member.name} registered a passkey`);
		return me(ctx, member.id, raised);
	},

	"me.removePasskey": (ctx, { passkey }) => {
		const { member, session } = signedIn(ctx);
		ctx.hub.store.tx(() => {
			const row = ctx.db.query<{ credential_id: string; name: string }, [string, string]>("DELETE FROM passkeys WHERE id = ? AND member_id = ? RETURNING credential_id, name").get(passkey, member.id);
			if (!row) throw new ApiError("not_found", "there is no such passkey of yours");
			ctx.hub.forgetPasskey(row.credential_id);
			ctx.db.query("DELETE FROM sessions WHERE member_id = ? AND hash <> ?").run(member.id, session.hash);
			record(ctx, row.name, member.id);
		});
		return {};
	},

	"people.passkeys": (ctx, { person }) => {
		found(anyMember(ctx.db, person), "person");
		return { items: allOf(ctx, person).map(row => view(ctx, row)) };
	},

	"people.createPasskeyCode": (ctx, { id, person }) => {
		const { id: rp } = relyingParty(ctx);
		const by = signedIn(ctx).member.id;
		const made = ctx.hub.store.tx(now => {
			const member = present(ctx, person);
			if (repeated(ctx, id, { person }, ctx.db.query("SELECT 1 FROM passkey_codes WHERE id = ?").get(id) !== null)) return undefined;
			if (member.role === "member") throw new ApiError("conflict", `${member.name} is a member, and members need no passkey; give them the role first`);
			if (member.suspended_at !== null || member.lapsed_at !== null) throw new ApiError("conflict", `${member.name} is suspended`);
			if (allOf(ctx, person).some(row => row.rp_id === rp)) throw new ApiError("conflict", `${member.name} has a passkey; remove it first if it is lost`);
			const code = newSecret();
			// One open for each person: a new one ends the one before.
			ctx.db.query("INSERT OR REPLACE INTO passkey_codes(member_id, id, hash, made_by, expires_at) VALUES(?, ?, ?, ?, ?)").run(person, id, sha256(code), by, now + CODE_MS);
			record(ctx, member.name, person);
			return { code, expires_at: now + CODE_MS };
		});
		if (made) return { id, ...made };
		const row = ctx.db.query<{ expires_at: number }, [string]>("SELECT expires_at FROM passkey_codes WHERE id = ?").get(id);
		return { id, expires_at: found(row ?? undefined, "code").expires_at };
	},

	"people.removePasskey": (ctx, { person, passkey }) => {
		const caller = signedIn(ctx);
		ctx.hub.store.tx(() => {
			const member = found(anyMember(ctx.db, person), "person");
			const row = ctx.db.query<{ credential_id: string; name: string }, [string, string]>("DELETE FROM passkeys WHERE id = ? AND member_id = ? RETURNING credential_id, name").get(passkey, person);
			if (!row) throw new ApiError("not_found", `${member.name} has no such passkey`);
			ctx.hub.forgetPasskey(row.credential_id);
			ctx.db.query("DELETE FROM sessions WHERE member_id = ?").run(person);
			ctx.db.query("DELETE FROM passkey_codes WHERE member_id = ?").run(person);
			record(ctx, `${member.name}: ${row.name}`, person);
		});
		if (caller.member.id === person) ctx.cookie = null;
		return {};
	},
};
