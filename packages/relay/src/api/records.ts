/** What happened: deliveries, without ever their text, and the audit log. */
import { ApiError, type AuditEntry, type Delivery, type Input } from "@omp-mesh/api";
import { labelOf } from "../store/directory";
import type { Ctx, Handlers } from "./context";

const OPEN = ["pending", "offered", "held", "granted", "unsure"];
const PAGE = 100;

interface DeliveryRow {
	id: string;
	row: number;
	sender_id: string;
	sender: string;
	from_address: string;
	to_text: string;
	recipient_id: string | null;
	recipient: string | null;
	project_id: string;
	project: string;
	kind: Delivery["kind"];
	state: Delivery["state"];
	reason: string | null;
	accepted_at: number;
	bytes: number;
}

function deliveries(ctx: Ctx, filter: Input<"deliveries.list">): { items: Delivery[]; next?: string } {
	const where: string[] = [];
	const params: (string | number)[] = [];
	const { state, person, project, before, limit = PAGE } = filter;
	if (state !== undefined) {
		const states = state === "open" ? OPEN : [state];
		where.push(`d.state IN (${states.map(() => "?").join(",")})`);
		params.push(...states);
	}
	if (person !== undefined) {
		where.push("(d.from_member = ? OR d.to_member = ?)");
		params.push(person, person);
	}
	if (project !== undefined) {
		where.push("d.project_id = ?");
		params.push(project);
	}
	if (before !== undefined) {
		const [at, row] = before.split(":").map(Number);
		if (!Number.isSafeInteger(at) || !Number.isSafeInteger(row)) throw new ApiError("bad_request", "before is not a value `next` gave");
		where.push("(e.accepted_at, e.rowid) < (?, ?)");
		params.push(at, row);
	}
	// The columns are named one by one: the text and what would confirm a guess of it are not among them.
	const rows = ctx.db
		.query<DeliveryRow, (string | number)[]>(
			`SELECT e.id, e.rowid AS row, d.from_member AS sender_id, s.name AS sender, e.from_address, e.to_text, d.to_member AS recipient_id, r.name AS recipient,
				d.project_id, p.name AS project, e.kind, d.state, d.reason, e.accepted_at, d.bytes
			 FROM envelopes e JOIN deliveries d ON d.envelope_id = e.id
			 JOIN members s ON s.id = d.from_member LEFT JOIN members r ON r.id = d.to_member JOIN projects p ON p.id = d.project_id
			 ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY e.accepted_at DESC, e.rowid DESC LIMIT ?`,
		)
		.all(...params, limit + 1);
	const last = rows.length > limit ? rows[limit - 1] : undefined;
	return {
		items: rows.slice(0, limit).map(row => ({
			id: row.id,
			sender: { person: { id: row.sender_id, name: row.sender }, address: row.from_address },
			to: row.to_text,
			recipient: row.recipient_id !== null && row.recipient !== null ? { id: row.recipient_id, name: row.recipient } : undefined,
			project: { id: row.project_id, name: row.project },
			kind: row.kind,
			state: row.state,
			why: row.reason ?? undefined,
			sent_at: row.accepted_at,
			// Coarse: an exact size beside a time tells short answers apart.
			size_kib: row.bytes <= 1024 ? 1 : row.bytes <= 4096 ? 4 : row.bytes <= 16384 ? 16 : 32,
		})),
		next: last && `${last.accepted_at}:${last.row}`,
	};
}

interface AuditRow {
	id: number;
	at: number;
	actor: string;
	actor_kind: AuditEntry["actor_kind"];
	actor_person: string | null;
	action: string;
	subject: string;
	address: string | null;
	result: AuditEntry["result"];
}

const AUDIT = "SELECT id, at, actor, actor_kind, actor_person, action, subject, address, result FROM audit";

/** How many entries an export reads before it lets everything else have a turn. */
const EXPORT_BATCH = 2000;

/** Ids are read as what they stand for; each is looked up once. */
function reader(ctx: Ctx): (row: AuditRow) => AuditEntry {
	const labels = new Map<string, string>();
	const label = (value: string) => {
		let found = labels.get(value);
		if (found === undefined) labels.set(value, (found = labelOf(ctx.db, value)));
		return found;
	};
	return row => ({
		id: row.id,
		at: row.at,
		actor: label(row.actor),
		actor_kind: row.actor_kind,
		actor_person: row.actor_person ?? undefined,
		action: row.action,
		target: /^[0-9a-f-]{36}$/.test(row.subject) ? label(row.subject) : row.subject,
		address: row.address ?? undefined,
		result: row.result,
	});
}

export const records: Handlers<"deliveries.list" | "audit.list" | "audit.export"> = {
	"deliveries.list": deliveries,

	"audit.list": (ctx, { person, action, result, from, to, before, limit = PAGE }) => {
		const where: string[] = [];
		const params: (string | number)[] = [];
		if (person !== undefined) {
			// By them, to them, or by and to a machine of theirs.
			const machines = "(SELECT id FROM devices WHERE member_id = ?)";
			where.push(`(person = ? OR actor = ? OR actor IN ${machines} OR subject IN ${machines})`);
			params.push(person, person, person, person);
		}
		for (const [clause, value] of [
			["action = ?", action],
			["result = ?", result],
			["at >= ?", from],
			["at <= ?", to],
			["id < ?", before],
		] as const) {
			if (value === undefined) continue;
			where.push(clause);
			params.push(value);
		}
		const rows = ctx.db.query<AuditRow, (string | number)[]>(`${AUDIT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...params, limit + 1);
		const items = rows.slice(0, limit).map(reader(ctx));
		return { items, next: rows.length > limit ? rows[limit - 1].id : undefined };
	},

	"audit.export": async (ctx, { from = 0, to = Number.MAX_SAFE_INTEGER }) => {
		const read = reader(ctx);
		const batch = ctx.db.query<AuditRow, [number, number, number, number]>(`${AUDIT} WHERE id > ? AND at >= ? AND at <= ? ORDER BY id LIMIT ?`);
		const lines: string[] = [];
		for (let after = 0; ; ) {
			const rows = batch.all(after, from, to, EXPORT_BATCH);
			for (const row of rows) lines.push(`${JSON.stringify(read(row))}\n`);
			if (rows.length < EXPORT_BATCH) return lines.join("");
			after = rows[rows.length - 1].id;
			await Bun.sleep(0);
		}
	},
};
