/** `/mesh`: what is going on, joining a relay, adding a machine, leaving. Everything else happens by itself. */
import { hostname } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { type EnrollCode, isMemberName, parseCode, relayUrl } from "@omp-mesh/protocol";
import { catchUp, type Confirm, currentEnv, whyNot } from "./binding";
import { RelayStore } from "./config";
import { join, leaveRelay } from "./link";
import type { Mesh } from "./mesh";
import { checkoutOf } from "./repos";
import { UNVOUCHED } from "./wording";

const HELP = "/mesh shows who is here. /mesh connect <code> [as <name>] joins a relay; without a code it makes one for another machine of yours. /mesh leave removes this machine's access.";

const STATES = { connecting: "connecting", up: "connected", down: "reconnecting", untrusted: "not connected", revoked: "removed", version: "not connected", replaced: "open in another omp" };
const OUTCOMES = { read: "read by", answered: "answered by", refused: "refused by", unknown: "taken, maybe not read, by" };

export function registerCommands(pi: ExtensionAPI, mesh: Mesh): void {
	pi.registerCommand("mesh", {
		description: "Teammates' agents: who is here, connect, leave",
		handler: async (args, ctx) => {
			// A pasted code can bring line breaks with it, so only the first word is split off.
			const [, verb, rest] = /^\s*(\S*)\s*([\s\S]*?)\s*$/.exec(args) ?? ["", "", ""];
			try {
				await mesh.ready;
				if (verb === "") ctx.ui.notify(await status(pi, mesh, ctx));
				else if (verb === "connect" && rest) await connect(pi, mesh, rest, ctx);
				else if (verb === "connect" && mesh.store) await makeCode(mesh, ctx);
				else if (verb === "connect") await askAgain(pi, mesh, ctx);
				else if (verb === "leave") await leave(mesh, ctx);
				else ctx.ui.notify(HELP);
			} catch (error) {
				ctx.ui.notify(`omp-mesh: ${error instanceof Error ? error.message : "that did not work"}`, "error");
			}
		},
	});
}

/** A conversation nobody has used yet has nothing to protect: what was decided about it can be decided again. */
const isUnused = (ctx: ExtensionCommandContext): boolean => !ctx.sessionManager.getEntries().some(entry => entry.type === "message");

async function rebind(pi: ExtensionAPI, mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	mesh.bind(pi, ctx, { unused: isUnused(ctx) });
	await mesh.ready;
}

const asker =
	(ctx: ExtensionCommandContext): Confirm =>
	async (title, message) =>
		ctx.hasUI ? ctx.ui.confirm(title, message) : undefined;

/** What follows `/mesh connect`: the code, however it was wrapped, and the name this machine is to have. */
export function joinArguments(text: string): { code: EnrollCode; name?: string } {
	const as = /\s+as\s+(\S+)$/.exec(text);
	const name = as?.[1].toLowerCase();
	if (name !== undefined && !isMemberName(name)) throw new Error(`a machine cannot be called ${name}. Use up to 24 letters, digits and hyphens, and not main, all, peers, parent or anyone`);
	// A code holds no white space, so any there is came from copying it; the command may have been copied along.
	const pasted = text
		.slice(0, as?.index)
		.replace(/\s+/g, "")
		.replace(/^\/meshconnect/, "")
		.replace(/^(["'`])(.*)\1$/, "$2");
	const code = parseCode(pasted);
	if (code) return { code, ...(name !== undefined ? { name } : {}) };
	if (!pasted.startsWith("ompm1:")) throw new Error("that is not a join code: one starts with ompm1:. Copy it whole and paste it after /mesh connect");
	const url = pasted.slice(pasted.indexOf("@") + 1);
	if (pasted.includes("@") && url.startsWith("ws://") && URL.canParse(url) && !relayUrl(url))
		throw new Error(`the code points at ${url}, and a relay on another machine has to be reached over wss://. Ask for a new code made with the relay's wss:// address`);
	throw new Error("that is not a complete code. Copy it whole, from ompm1: to the end of the relay's address, and paste it after /mesh connect");
}

async function connect(pi: ExtensionAPI, mesh: Mesh, text: string, ctx: ExtensionCommandContext): Promise<void> {
	const { code, name } = joinArguments(text);
	// Read before joining writes over it: its key is what can still remove the old device.
	const known = RelayStore.all(mesh.root, () => {}).find(store => store.settings.key === code.relayKey);
	const { host } = new URL(code.url);
	const joined = await join(mesh.root, code, name ?? hostname(), async (owners, member) => {
		const list = owners.length ? owners.map(owner => `  ${owner}`).join("\n") : "  (no repositories yet; you are asked when there are some)";
		const whose =
			member === undefined
				? "The relay does not say whose this machine would become: this code was used before."
				: `This machine will then count as ${member}'s, so say No if the code came from somebody else, or if ${member} is not you.`;
		const before = known && member !== undefined && known.settings.member !== member ? `\nIt is joined there as ${known.settings.member} now; going on replaces that.` : "";
		return ctx.ui.confirm(
			member === undefined ? `Join ${host}?` : `Join ${host} as ${member}?`,
			`${whose}${before}\n\nIt covers repositories of:\n${list}\n\nWhen you work in one of its repositories, omp connects by itself. People on that project see that you are there, your branch and issue, and can ask your agents.`,
		);
	});
	if (!joined) return;
	const { member, deviceName } = joined.store.settings;
	// A conversation of this relay gets the new membership right away, so does one that was not used yet.
	if (isUnused(ctx) || mesh.record.relay === code.relayKey) await rebind(pi, mesh, ctx);
	const next =
		mesh.store?.settings.key === code.relayKey
			? "This conversation is connected; from now on omp connects by itself."
			: "omp connects by itself in the next conversation you start in one of its repositories.";
	const renamed = name !== undefined && name !== deviceName ? ` (${name} is taken there)` : "";
	ctx.ui.notify(`Joined as ${member} on ${deviceName}${renamed}. ${next}`);
	// The old device counted among the person's others, unless the relay had removed it before.
	const others = known && (await replace(known, code.url, ctx)) ? joined.others - 1 : joined.others;
	// With no vouching code, only the person's having no other machine lets this one in.
	if (!code.vouch && others > 0) ctx.ui.notify(`omp-mesh: ${UNVOUCHED}. The relay has ${others} other machine(s) of yours.`, "warning");
}

/** Removes what this machine was on the relay before it joined again. False when the relay had already done that. */
async function replace(old: RelayStore, url: string, ctx: ExtensionCommandContext): Promise<boolean> {
	const { member, deviceName } = old.settings;
	try {
		if (!(await leaveRelay(old, url))) return false;
		ctx.ui.notify(`This machine had joined before as ${member} on ${deviceName}; the relay has removed that one. Other omp windows still open on it say so until /new or a restart.`);
	} catch (error) {
		const why = error instanceof Error ? error.message : "it could not be told";
		ctx.ui.notify(`This machine had joined before, and that membership could not be removed: ${why}. Have whoever runs the relay remove ${member}'s device ${deviceName}.`, "warning");
	}
	return true;
}

async function makeCode(mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	if (mesh.linkState !== "up") throw new Error(mesh.linkProblem ?? "a code can only be made while the relay is connected. Try again when /mesh says connected");
	const command = `/mesh connect ${await mesh.makeCode()}`;
	await copyToClipboard(command).catch(() => {});
	ctx.ui.notify(
		`On your other machine, in omp, within ten minutes:\n\n${command}\n\nIt was also sent to your clipboard, if your terminal allows that. Line breaks picked up in copying do not matter.\nIt works once: pasting it a second time removes the machine that used it first. Whoever has it can join as you.`,
	);
}

/** `/mesh connect` in a conversation on no relay: a No said about this folder is taken back, and the person asked again. */
async function askAgain(pi: ExtensionAPI, mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	const stores = RelayStore.all(mesh.root, () => {});
	const checkout = await checkoutOf(ctx.sessionManager.getCwd());
	const taken = checkout ? stores.map(store => store.reconsider(checkout.root, checkout.repos)).includes(true) : false;
	await catchUp(stores, checkout, currentEnv(), asker(ctx));
	if (isUnused(ctx) && stores.length > 0) await rebind(pi, mesh, ctx);
	if (mesh.store) ctx.ui.notify(`This conversation is connected to ${mesh.store.label}.`);
	else if (taken && !isUnused(ctx)) ctx.ui.notify("What you said No to is asked again in the next conversation you start here (/new).");
	else ctx.ui.notify(`omp-mesh: ${whyNot(stores, checkout, currentEnv(), mesh.record.relay)}\nA code for another machine is made in a conversation that is connected.`);
}

async function leave(mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	const stores = mesh.store ? [mesh.store] : RelayStore.all(mesh.root, () => {});
	if (stores.length === 0) throw new Error("this machine has not joined a relay, so there is nothing to leave");
	const store = stores.length === 1 ? stores[0] : await choose(stores, ctx);
	if (!store) return;
	const { label } = store;
	const answered = mesh.store?.settings.key === store.settings.key ? mesh.answered : [];
	const lost = answered.length > 0 ? ` ${answered.length} message(s) answered in your name, from ${[...new Set(answered)].join(", ")}, will never enter this conversation. /mesh shows them until you leave.` : "";
	if (!(await ctx.ui.confirm(`Leave ${label}?`, `The relay stops accepting this machine's key, and this machine forgets it. Joining again needs a new code.${lost}`))) return;
	const { member, deviceName } = store.settings;
	// The connection goes first: the relay would otherwise close it as that of a removed machine.
	if (mesh.store?.settings.key === store.settings.key) mesh.leaveRelay();
	else store.forget();
	const kept = `Uninstalling the plugin does not delete ${mesh.root}; remove that folder if you are done with omp-mesh.`;
	try {
		await leaveRelay(store);
		ctx.ui.notify(`Left ${label}. ${kept}`);
	} catch (error) {
		const why = error instanceof Error ? error.message : "it could not be told";
		ctx.ui.notify(`Left ${label} here, but the relay was not told: ${why}. Have whoever runs it remove ${member}'s device ${deviceName}. ${kept}`, "warning");
	}
}

async function choose(stores: RelayStore[], ctx: ExtensionCommandContext): Promise<RelayStore | undefined> {
	const names = stores.map(store => `${store.label} (${store.settings.member})`);
	const picked = await ctx.ui.select("Which relay is this machine to leave?", names);
	return picked === undefined ? undefined : stores[names.indexOf(picked)];
}

/** What `/mesh` says. On no relay, it looks again first: the person is here to be asked. */
async function status(pi: ExtensionAPI, mesh: Mesh, ctx: ExtensionCommandContext): Promise<string> {
	if (mesh.store) return describe(mesh, mesh.store);
	const stores = RelayStore.all(mesh.root, () => {});
	const checkout = await checkoutOf(ctx.sessionManager.getCwd());
	if (mesh.record.relay === null) {
		await catchUp(stores, checkout, currentEnv(), asker(ctx));
		if (isUnused(ctx) && stores.length > 0) {
			await rebind(pi, mesh, ctx);
			if (mesh.store) return describe(mesh, mesh.store);
		}
	}
	return `omp-mesh: this conversation is not connected. ${whyNot(stores, checkout, currentEnv(), mesh.record.relay)}\n${HELP}`;
}

function describe(mesh: Mesh, store: RelayStore): string {
	const { record, linkState = "connecting" } = mesh;
	const { member, deviceName } = store.settings;
	const lines = [`${store.label}: ${STATES[linkState]} as ${mesh.address ?? `${member} (${deviceName})`}`];
	if (mesh.linkProblem) lines.push(`Because ${mesh.linkProblem}.`);
	if (!mesh.vouched) lines.push(`Not vouched for: ${UNVOUCHED}.`);
	if (record.held) lines.push(`Asks before sending: this conversation read ${record.held.what}.`);
	if (record.mesh) lines.push("Messages from the mesh are part of this conversation: pushes, GitHub writes and deploys ask first.");
	if (mesh.waiting) lines.push(`${mesh.waiting} message(s) wait for your next prompt.`);
	const numbers = mesh.numbers();
	if (numbers) lines.push(numbers);
	for (const { from, text, answer, because } of mesh.pending()) {
		lines.push(`  from ${from}${because ? ` (waits ${because})` : ""}: ${text}`);
		if (answer !== undefined) lines.push(`    answered in your name: ${answer}`);
	}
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
		lines.push("", "The last messages to you, and what became of them:");
		for (const { from, by, minutesAgo, outcome } of landed)
			lines.push(`  from ${from}: ${OUTCOMES[outcome]} ${by}${by === mesh.address ? " (here)" : ""}, ${minutesAgo < 60 ? `${minutesAgo} min` : `${Math.floor(minutesAgo / 60)} h`} ago`);
		lines.push("A machine you do not know? Have whoever runs the relay remove it: what it read comes back to you.");
	}
	return lines.join("\n");
}
