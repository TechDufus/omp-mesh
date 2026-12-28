/** The relay itself: its state, settings and backups. */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApiError, type Backup, type Health, type Settings } from "@omp-mesh/api";
import { fileReason } from "../store/backup";
import { dateOf, zoneName } from "../store/days";
import { prepareDir } from "../store/db";
import { type Ctx, type Handlers, record, sameVersion } from "./context";
import { accountOf } from "./people";

/** Where backups made through the API are written; none can be downloaded, so the path is never the caller's. */
const BACKUP_DIR = "backups";

function backups(ctx: Ctx): Backup[] {
	const dir = join(ctx.dir, BACKUP_DIR);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return [];
		throw error;
	}
	return names
		.filter(name => name.endsWith(".db"))
		.map(name => {
			const { mtimeMs, size } = statSync(join(dir, name));
			return { name, at: Math.floor(mtimeMs), bytes: size };
		})
		.sort((a, b) => b.name.localeCompare(a.name));
}

function health(ctx: Ctx): Health {
	const db = ctx.db;
	const now = ctx.hub.store.now();
	const count = (sql: string, ...params: number[]) => db.query<{ n: number }, number[]>(sql).get(...params)?.n ?? 0;
	const people = new Set<string>();
	const machines = new Set<string>();
	let conversations = 0;
	for (const c of ctx.hub.live.values()) {
		if (!c.conn) continue;
		people.add(c.memberId);
		machines.add(c.deviceId);
		conversations++;
	}
	const oldest = db
		.query<{ at: number | null }, []>("SELECT min(e.accepted_at) AS at FROM deliveries d JOIN envelopes e ON e.id = d.envelope_id WHERE d.state IN ('pending','offered','held','granted','unsure')")
		.get()?.at;
	const latest = backups(ctx)[0];
	return {
		version: ctx.updates.version,
		...(ctx.updates.revision ? { revision: ctx.updates.revision } : {}),
		now,
		started_at: ctx.startedAt,
		public_url: ctx.publicUrl,
		connected: { people: people.size, machines: machines.size, conversations },
		people: {
			active: count("SELECT count(*) AS n FROM members WHERE removed_at IS NULL AND suspended_at IS NULL AND lapsed_at IS NULL"),
			suspended: count("SELECT count(*) AS n FROM members WHERE removed_at IS NULL AND (suspended_at IS NOT NULL OR lapsed_at IS NOT NULL)"),
			removed: count("SELECT count(*) AS n FROM members WHERE removed_at IS NOT NULL"),
		},
		teams: count("SELECT count(*) AS n FROM teams"),
		projects: count("SELECT count(*) AS n FROM projects WHERE archived_at IS NULL"),
		machines: {
			active: count("SELECT count(*) AS n FROM devices WHERE revoked_at IS NULL"),
			unvouched: count("SELECT count(*) AS n FROM devices WHERE revoked_at IS NULL AND vouched = 0"),
		},
		deliveries: {
			open: count("SELECT count(*) AS n FROM deliveries WHERE state IN ('pending','offered','held','granted','unsure')"),
			held: count("SELECT count(*) AS n FROM deliveries WHERE state = 'held'"),
			failed_24h: count(
				"SELECT count(*) AS n FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id WHERE e.accepted_at > ? AND d.state IN ('refused','expired','unconfirmed')",
				now - 86_400_000,
			),
			oldest_open_s: oldest == null ? undefined : Math.floor((now - oldest) / 1000),
		},
		database_bytes: count("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()"),
		backup: latest && { name: latest.name, at: latest.at },
		github: signInHealth(ctx),
		ending: ending(ctx),
		proxy: ctx.hub.proxyRefused,
		passkeys: passkeyHealth(ctx),
		update: ctx.updates.state(),
	};
}

function passkeyHealth(ctx: Ctx): Health["passkeys"] {
	const { required, rp } = ctx.passkeys;
	// Without an address for passkeys none works, and every comparison with NULL says so.
	const here = rp?.id ?? null;
	return {
		required,
		origin: rp?.origin,
		elsewhere: ctx.db.query<{ n: number }, [string | null]>("SELECT count(*) AS n FROM passkeys WHERE rp_id IS NOT ?").get(here)?.n ?? 0,
		without: ctx.db
			.query<{ id: string; name: string }, [string | null]>(
				`SELECT id, name FROM members m WHERE role <> 'member' AND removed_at IS NULL AND suspended_at IS NULL AND lapsed_at IS NULL
				 AND NOT EXISTS(SELECT 1 FROM passkeys p WHERE p.member_id = m.id AND p.rp_id = ?) ORDER BY name`,
			)
			.all(here),
	};
}

function signInHealth(ctx: Ctx): Health["github"] {
	const state = ctx.github.state();
	return state.app && { who: state.app.who, organization: state.app.organization, ok_at: state.ok_at, problem: state.problem, waiting: state.waiting };
}

/** Invited people whose access by invitation ends within two weeks and who have nothing else that ends later. */
function ending(ctx: Ctx): Health["ending"] {
	const today = ctx.hub.meter.day();
	return ctx.db
		.query<{ id: string; name: string; ends_day: number }, [number, number]>(
			`SELECT m.id, m.name, i.ends_day FROM identities i JOIN members m ON m.id = i.member_id
			 WHERE i.ends_day > ? AND i.ends_day <= ? AND m.removed_at IS NULL AND m.lapsed_at IS NULL AND coalesce(i.org_member, 0) = 0 ORDER BY i.ends_day, m.name`,
		)
		.all(today, today + 14)
		.map(row => ({ person: { id: row.id, name: row.name }, github: accountOf(ctx, row.id)?.login, ends: dateOf(row.ends_day) }));
}

function settings(ctx: Ctx): Settings {
	const row = ctx.db
		.query<{ new_projects_hidden: number; metrics: Settings["metrics"]; time_zone: string; check_updates: number; version: number }, []>(
			"SELECT new_projects_hidden, metrics, time_zone, check_updates, version FROM settings",
		)
		.get();
	if (!row) throw new Error("the relay database has no settings");
	return {
		...row,
		new_projects_hidden: row.new_projects_hidden === 1,
		check_updates: row.check_updates === 1,
		...(ctx.updates.forcedOff ? { check_updates_locked: true } : {}),
		public_url: ctx.publicUrl,
	};
}

export const system: Handlers<"health.get" | "health.checkUpdate" | "settings.get" | "settings.update" | "backups.list" | "backups.create"> = {
	"health.get": health,
	"health.checkUpdate": async ctx => {
		try {
			await ctx.updates.checkNow();
		} catch (error) {
			throw new ApiError("conflict", error instanceof Error ? error.message : "update checks are disabled on this relay");
		}
		return health(ctx);
	},
	"settings.get": settings,
	"settings.update": (ctx, { new_projects_hidden, metrics, time_zone, check_updates, version }) => {
		const zone = time_zone === undefined ? undefined : zoneName(time_zone);
		if (time_zone !== undefined && zone === undefined) throw new ApiError("bad_request", `${time_zone} is not a time zone; name one such as Europe/Berlin`);
		ctx.hub.changeSettings(() => {
			sameVersion(settings(ctx), version);
			ctx.db
				.query(
					"UPDATE settings SET new_projects_hidden = coalesce(?, new_projects_hidden), metrics = coalesce(?, metrics), time_zone = coalesce(?, time_zone), check_updates = coalesce(?, check_updates), version = version + 1",
				)
				.run(
					new_projects_hidden === undefined ? null : Number(new_projects_hidden),
					metrics ?? null,
					zone ?? null,
					check_updates === undefined ? null : Number(check_updates),
				);
			const changed = [
				...(new_projects_hidden === undefined ? [] : [`new projects ${new_projects_hidden ? "hidden" : "listed"}`]),
				...(metrics === undefined ? [] : [`numbers ${metrics === "groups" ? "only of groups" : "per person"}`]),
				...(zone === undefined ? [] : [`time zone ${zone}`]),
				...(check_updates === undefined ? [] : [`update checks ${check_updates ? "on" : "off"}`]),
			];
			record(ctx, changed.join(", "));
		});
		return settings(ctx);
	},
	"backups.list": ctx => ({ items: backups(ctx) }),
	"backups.create": async ctx => {
		const now = ctx.hub.store.now();
		const name = `relay-${new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${crypto.randomUUID().slice(0, 4)}.db`;
		const dir = join(ctx.dir, BACKUP_DIR);
		prepareDir(dir);
		try {
			await ctx.hub.backup(join(dir, name));
		} catch (error) {
			ctx.hub.log(`a backup failed: ${fileReason(error)}`);
			throw error;
		}
		ctx.hub.store.tx(() => record(ctx, name));
		ctx.hub.log(`wrote a backup to ${join(dir, name)}`);
		const made = backups(ctx).find(each => each.name === name);
		if (!made) throw new Error("the backup is gone");
		return made;
	},
};
