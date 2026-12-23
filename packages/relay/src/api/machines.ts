/** Machines of everyone. Removing one is the hub's revocation, which also survives an older database. */
import { ApiError, type Machine, type Output, type Ref } from "@omp-mesh/api";
import { type DeviceRow, deviceById } from "../store/directory";
import { actorOf, type Ctx, found, type Handlers } from "./context";

interface MachineRow {
	id: string;
	member_id: string;
	member: string;
	name: string;
	vouched: number;
	created_at: number;
	revoked_at: number | null;
	revoked_why: DeviceRow["revoked_why"];
	last_seen_at: number | null;
}

export function machinesWhere(ctx: Ctx, where: string, ...params: string[]): Machine[] {
	const conversations = new Map<string, Machine["conversations"]>();
	for (const c of ctx.hub.live.values()) {
		const issue = c.issue && { repo: c.issue.repo, number: c.issue.number };
		const entry = { address: c.address, state: c.conn ? c.state : ("away" as const), issue };
		const list = conversations.get(c.deviceId);
		if (list) list.push(entry);
		else conversations.set(c.deviceId, [entry]);
	}
	return ctx.db
		.query<MachineRow, string[]>(
			`SELECT d.id, d.member_id, m.name AS member, d.name, d.vouched, d.created_at, d.revoked_at, d.revoked_why,
				(SELECT max(a.last_seen_at) FROM agents a WHERE a.device_id = d.id) AS last_seen_at
			 FROM devices d JOIN members m ON m.id = d.member_id WHERE ${where} ORDER BY m.name, d.created_at, d.name`,
		)
		.all(...params)
		.map(row => ({
			id: row.id,
			name: row.name,
			person: { id: row.member_id, name: row.member },
			vouched: row.vouched === 1,
			created_at: row.created_at,
			removed_at: row.revoked_at ?? undefined,
			removed_why: row.revoked_why ?? undefined,
			conversations: conversations.get(row.id) ?? [],
			last_seen_at: row.last_seen_at ?? undefined,
		}));
}

export function removeMachine(ctx: Ctx, device: DeviceRow, keepAdded: boolean | undefined): Output<"machines.remove"> {
	if (device.revoked_at !== null) throw new ApiError("conflict", `${device.name} was already removed`);
	const { removed, kept } = ctx.hub.revoke(device.id, actorOf(ctx.caller), "removed", keepAdded);
	const ref = ({ id, name }: DeviceRow): Ref => ({ id, name });
	return { removed: removed.map(ref), kept: kept.map(ref) };
}

export const machines: Handlers<"machines.list" | "machines.get" | "machines.remove"> = {
	"machines.list": ctx => ({ items: machinesWhere(ctx, "d.revoked_at IS NULL") }),
	"machines.get": (ctx, { machine }) => found(machinesWhere(ctx, "d.id = ?", machine)[0], "machine"),
	"machines.remove": (ctx, { machine, keep_added }) => removeMachine(ctx, found(deviceById(ctx.db, machine), "machine"), keep_added),
};
