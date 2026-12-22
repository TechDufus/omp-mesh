/** `/mesh`: what is going on, joining a relay, adding a machine, leaving. Everything else happens by itself. */
import { hostname } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { parseCode } from "@omp-mesh/protocol";
import { RelayStore } from "./config";
import { join } from "./link";
import type { Mesh } from "./mesh";

const HELP = "/mesh shows who is here. /mesh connect <code> joins a relay; without a code it makes one for another machine of yours. /mesh leave removes this machine's access.";

export function registerCommands(pi: ExtensionAPI, mesh: Mesh): void {
	pi.registerCommand("mesh", {
		description: "Teammates' agents: who is here, connect, leave",
		handler: async (args, ctx) => {
			const [verb = "", ...rest] = args.trim().split(/\s+/);
			try {
				await mesh.ready;
				if (verb === "") ctx.ui.notify(describe(mesh));
				else if (verb === "connect" && rest.length > 0) await connect(pi, mesh, rest.join(" "), ctx);
				else if (verb === "connect") ctx.ui.notify(`On your other machine, in omp, within ten minutes:\n\n/mesh connect ${await mesh.makeCode()}\n\nIt works once. Whoever has it can join as you.`);
				else if (verb === "leave") await leave(mesh, ctx);
				else ctx.ui.notify(HELP);
			} catch (error) {
				ctx.ui.notify(`omp-mesh: ${error instanceof Error ? error.message : "that did not work"}`, "error");
			}
		},
	});
}

async function connect(pi: ExtensionAPI, mesh: Mesh, text: string, ctx: ExtensionCommandContext): Promise<void> {
	const code = parseCode(text);
	if (!code) throw new Error("that is not a complete code. Copy it whole, from ompm1: to the end");
	const known = RelayStore.all(mesh.root, () => {}).find(store => store.settings.key === code.relayKey);
	const store = await join(mesh.root, code, hostname(), async owners => {
		const list = owners.length ? owners.map(owner => `  ${owner}`).join("\n") : "  (no repositories yet)";
		return ctx.ui.confirm(
			`Join ${new URL(code.url).hostname}?`,
			`It covers repositories of:\n${list}\n\nWhen you work in one of its repositories, omp connects by itself. People on that project see that you are there, your branch and issue, and can ask your agents.`,
		);
	});
	if (!store) return;
	if (known) ctx.ui.notify("This machine had joined before; the new membership replaces the old one.");
	const { member, deviceName } = store.settings;
	// A conversation nobody has used yet has nothing to protect: it can start on the mesh right away.
	const unused = !ctx.sessionManager.getEntries().some(entry => entry.type === "message");
	if (unused) {
		mesh.bind(pi, ctx, { unused });
		await mesh.ready;
	}
	const next = mesh.store ? "This conversation is connected; from now on omp connects by itself." : "omp connects by itself in the next conversation you start in one of its repositories.";
	ctx.ui.notify(`Joined as ${member} on ${deviceName}. ${next}`);
}

async function leave(mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	const store = mesh.store;
	if (!store) throw new Error("this conversation has no relay to leave. Open omp in one of its repositories first");
	const { hostname: name } = new URL(store.settings.url);
	if (!(await ctx.ui.confirm(`Leave ${name}?`, "This machine forgets the relay and its key. Joining again needs a new code."))) return;
	mesh.leaveRelay();
	ctx.ui.notify(`Left ${name}. Whoever runs the relay can also remove this machine there.`);
}

function describe(mesh: Mesh): string {
	const { store, record } = mesh;
	if (!store) return record.relay ? "omp-mesh: this conversation belongs to a relay that is not available in this omp profile." : `omp-mesh: this conversation is not on a relay.\n${HELP}`;
	const { member, deviceName, url } = store.settings;
	const lines = [`${new URL(url).hostname}: ${mesh.linkState === "up" ? "connected" : mesh.linkState} as ${mesh.address ?? `${member} (${deviceName})`}`];
	if (record.held) lines.push(`Asks before sending: this conversation read ${record.held.what}.`);
	if (record.mesh) lines.push("Messages from the mesh are part of this conversation: pushes, GitHub writes and deploys ask first.");
	if (mesh.waiting) lines.push(`${mesh.waiting} message(s) wait for your next prompt.`);
	const roster = mesh.roster();
	for (const { project, peers } of roster?.joined ?? []) {
		lines.push("", peers.length ? project : `${project}: nobody else here yet`);
		for (const peer of peers) {
			lines.push(`  ${peer.member}${peer.conversations.length ? "" : "  not there"}`);
			for (const { address, state, branch, issue } of peer.conversations) lines.push(`    ${address}  ${state}${branch ? `  ${branch}` : ""}${issue ? `  #${issue.number}` : ""}`);
		}
	}
	const landed = mesh.landed().slice(0, 5);
	if (landed.length) {
		lines.push("", "Your last messages, and where they were read:");
		for (const { from, by, minutesAgo } of landed) lines.push(`  from ${from} → ${by}${by === mesh.address ? " (here)" : ""}, ${minutesAgo < 60 ? `${minutesAgo} min` : `${Math.floor(minutesAgo / 60)} h`} ago`);
		lines.push("A machine you do not know? Have whoever runs the relay remove it: what it read comes back to you.");
	}
	if (roster?.others.length) lines.push("", `Other projects: ${roster.others.join(", ")}`);
	return lines.join("\n");
}
