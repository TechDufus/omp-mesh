/** Service keys: ranked below an admin, answering for the person who made or last rotated them. */
import { ApiError, type Scope, type ServiceKey } from "@omp-mesh/api";
import { newSecret, sha256, DAY } from "@omp-mesh/protocol";
import { memberName } from "../store/directory";
import { type Ctx, found, type Handlers, plainName, record, repeated, signedIn } from "./context";

export const KEY_PREFIX = "ompm_sk_";
const DEFAULT_DAYS = 90;

export interface KeyRow {
	id: string;
	name: string;
	scopes: string;
	maker: string;
	created_at: number;
	expires_at: number;
	last_used_at: number | null;
	revoked_at: number | null;
}

const KEY = "SELECT id, name, scopes, maker, created_at, expires_at, last_used_at, revoked_at FROM service_keys";

export const keyById = (ctx: Ctx, id: string): KeyRow | undefined => ctx.db.query<KeyRow, [string]>(`${KEY} WHERE id = ?`).get(id) ?? undefined;

function view(ctx: Ctx, row: KeyRow): ServiceKey {
	return {
		id: row.id,
		name: row.name,
		scopes: JSON.parse(row.scopes) as Scope[],
		maker: { id: row.maker, name: memberName(ctx.db, row.maker) },
		created_at: row.created_at,
		expires_at: row.expires_at,
		last_used_at: row.last_used_at ?? undefined,
		revoked_at: row.revoked_at ?? undefined,
	};
}

const live = (ctx: Ctx, id: string): KeyRow => {
	const row = found(keyById(ctx, id), "key");
	if (row.revoked_at !== null) throw new ApiError("conflict", `the key ${row.name} has ended; make a new one`);
	return row;
};

export const keys: Handlers<"keys.list" | "keys.create" | "keys.rotate" | "keys.revoke"> = {
	"keys.list": ctx => ({ items: ctx.db.query<KeyRow, []>(`${KEY} ORDER BY created_at DESC, name`).all().map(row => view(ctx, row)) }),

	"keys.create": (ctx, { id, name, scopes, days = DEFAULT_DAYS }) => {
		const { member } = signedIn(ctx);
		if (scopes.length === 0) throw new ApiError("bad_request", "give the key at least one scope");
		const secret = `${KEY_PREFIX}${newSecret()}`;
		const made = ctx.hub.store.tx(now => {
			const wanted = [...new Set(scopes)].sort();
			if (repeated(ctx, id, { name, scopes: wanted, days }, keyById(ctx, id) !== undefined)) return false;
			plainName(name);
			ctx.db.query("INSERT INTO service_keys(id, name, hash, scopes, maker, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?, ?)").run(
				id,
				name,
				sha256(secret),
				JSON.stringify(wanted),
				member.id,
				now,
				now + days * DAY,
			);
			record(ctx, `key ${name}`);
			return true;
		});
		return { key: view(ctx, found(keyById(ctx, id), "key")), secret: made ? secret : undefined };
	},

	"keys.rotate": (ctx, { key }) => {
		const { member } = signedIn(ctx);
		const secret = `${KEY_PREFIX}${newSecret()}`;
		ctx.hub.store.tx(now => {
			const row = live(ctx, key);
			// The same length of life, from now.
			ctx.db.query("UPDATE service_keys SET hash = ?, maker = ?, created_at = ?, expires_at = ?, last_used_at = NULL WHERE id = ?").run(
				sha256(secret),
				member.id,
				now,
				now + (row.expires_at - row.created_at),
				key,
			);
			record(ctx, `key ${row.name}`);
		});
		return { key: view(ctx, found(keyById(ctx, key), "key")), secret };
	},

	"keys.revoke": (ctx, { key }) => {
		ctx.hub.store.tx(now => {
			const row = found(keyById(ctx, key), "key");
			if (row.revoked_at !== null) return;
			ctx.db.query("UPDATE service_keys SET revoked_at = ? WHERE id = ?").run(now, key);
			record(ctx, `key ${row.name}`);
		});
		return {};
	},
};
