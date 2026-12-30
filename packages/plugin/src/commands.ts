/** `/mesh`: what is going on, letting in what waits, joining a relay, adding a machine, leaving. Everything else happens by itself. */
import { readFileSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { type EnrollCode, isMemberName, MINUTE, parseCode, relayUrl, type WaitWhy, type WorkItem } from "@omp-mesh/protocol";
import { catchUp, type Confirm, currentEnv, whyNot } from "./binding";
import { RelayStore, writePrivate } from "./config";
import { holdText } from "./hold";
import { join, leaveRelay } from "./link";
import type { Mesh } from "./mesh";
import { checkoutOf, homeDir, isInside } from "./repos";
import { SealedMail } from "./sealed-mail";
import { versionText } from "./version";
import { UNVOUCHED } from "./wording";

const HELP =
	"/mesh shows who is here and what waits. /mesh inbox previews messages, lets you accept or dismiss them, change settings and revoke allowances. /mesh take lets in what your next prompt would, not inbox messages. /mesh connect <code> [as <name>] joins a relay; without a code it makes one for another machine of yours. /mesh leave removes this machine's access. /mesh identity shows its public keys. /mesh recover <member> <signing-key> <sealing-key> verifies a replacement after a member loses all known machines.";

/** What a message that only the relay still has waits for, by the relay's word for it. */
const WHY: Record<WaitWhy, string> = {
	rate: "for room in the limit you set",
	replies: "for you: agents have answered each other too often in a row",
	other: "for you",
};

/** Where the last code made here lies for the other machine to fetch, in the plugin's folder. */
const CODE_FILE = "join-code";
/** How long the relay takes a code. */
const CODE_MS = 10 * MINUTE;

const STATES = { connecting: "connecting", up: "connected", down: "reconnecting", untrusted: "not connected", suspended: "suspended", revoked: "removed", version: "not connected", replaced: "open in another omp" };
const OUTCOMES = { read: "read by", answered: "answered by", refused: "refused by", unknown: "taken, maybe not read, by" };

export function registerCommands(pi: ExtensionAPI, mesh: Mesh): void {
	// An omp that ended before a code's time was up left its file behind.
	const code = path.join(mesh.root, CODE_FILE);
	const written = statSync(code, { throwIfNoEntry: false })?.mtimeMs;
	if (written !== undefined && Date.now() - written >= CODE_MS) rmSync(code, { force: true });
	pi.registerCommand("mesh", {
		description: "Teammates' agents: who is here, inbox, what waits, connect, leave",
		handler: async (args, ctx) => {
			// A pasted code can bring line breaks with it, so only the first word is split off.
			const [, verb, rest] = /^\s*(\S*)\s*([\s\S]*?)\s*$/.exec(args) ?? ["", "", ""];
			try {
				await mesh.ready;
				if (verb === "") say(ctx, await status(pi, mesh, ctx));
				else if (verb === "take") await take(mesh, ctx);
				else if (verb === "inbox" && !rest) {
					needPerson(ctx, "the inbox is only shown to a person");
					if (ctx.sessionManager.getSessionId() !== mesh.sessionId) throw new Error("open the inbox from the connected main conversation");
					if (mesh.linkState !== "up") throw new Error(mesh.linkProblem ?? "open a connected conversation first");
					if (!mesh.vouched) throw new Error(UNVOUCHED);
					if (!mesh.inbox) throw new Error("the relay does not support the inbox. Ask whoever runs it to update it");
					await mesh.inbox.show(ctx);
				}
				else if (verb === "identity" && !rest) {
					const store = mesh.store;
					if (!store) throw new Error("open a conversation connected to your relay first");
					const encryptionKey = await new SealedMail(store.dir, store.settings.key).publicKey();
					say(ctx, `${store.settings.member}'s public keys for ${store.label}:\n  Signing: ${store.deviceKey.publicKey}\n  Sealing: ${encryptionKey}`);
				}
				else if (verb === "recover") await recover(mesh, rest, ctx);
				else if (verb === "connect" && rest) await connect(pi, mesh, rest, ctx);
				else if (verb === "connect" && mesh.store) await makeCode(mesh, ctx);
				else if (verb === "connect") await askAgain(pi, mesh, ctx);
				else if (verb === "leave") await leave(mesh, ctx);
				else say(ctx, HELP);
			} catch (error) {
				const text = `omp-mesh: ${error instanceof Error ? error.message : "that did not work"}`;
				// Without a screen, omp reports a command that throws: as `extension_error` over RPC, on stderr otherwise.
				if (!ctx.hasUI) throw new Error(text);
				ctx.ui.notify(text, "error");
			}
		},
	});
}

/** Without a screen omp drops what an extension notifies. Its own commands answer on stderr then, and so does this one. */
function say(ctx: ExtensionCommandContext, text: string): void {
	if (ctx.hasUI) ctx.ui.notify(text);
	else process.stderr.write(`${text}\n`);
}

/** Refuses what a person has to agree to where nobody can be asked: omp would take that for a No without a word. */
function needPerson(ctx: ExtensionCommandContext, what: string): void {
	if (!ctx.hasUI) throw new Error(`${what}. Run it in omp with a screen, or over RPC without --no-ui and answer what it asks`);
}

async function recover(mesh: Mesh, text: string, ctx: ExtensionCommandContext): Promise<void> {
	needPerson(ctx, "recovering a member's identity needs a person to verify the replacement");
	const [member, signing, sealing, extra] = text.split(/\s+/);
	if (!isMemberName(member) || !signing || !sealing || extra) throw new Error("use /mesh recover <member> <signing-key> <sealing-key> with both public keys from the replacement's /mesh identity");
	const store = mesh.store;
	const directory = mesh.recoveryDirectory();
	if (!store || !directory) throw new Error("open a connected conversation on a shared project with project messages available first");
	const commit = directory.prepareRecovery(member, signing, sealing);
	const question = `Verify both keys with ${member} outside this relay, using /mesh identity on the replacement.\nSigning: ${signing}\nSealing: ${sealing}\n\nThis machine will trust the replacement for ${member} across all projects on ${store.label}. Say No unless both keys match and the known machines were lost.`;
	if (!(await ctx.ui.confirm(`Trust a replacement for ${member} on ${store.label}?`, question))) return;
	if (mesh.store !== store || mesh.recoveryDirectory() !== directory) throw new Error("the connection changed; check the replacement again");
	commit();
	say(ctx, `Verified the replacement for ${member} on ${store.label}.`);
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
	if (name !== undefined && !isMemberName(name)) throw new Error(`a machine cannot be called ${name}. Use up to 24 letters, digits and hyphens, and not main, me, all, peers, parent or anyone`);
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
	needPerson(ctx, "joining needs a person to confirm whose machine this becomes");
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
			`${whose}${before}\n\nIt covers repositories of:\n${list}\n\nomp connects by itself in listed repositories of owners you accept, and only for projects you have access to. Joining this machine does not give you project access; whoever runs the relay controls that. People on your project see that you are there, your branch and issue.${owners.length ? " On GitHub, GitLab, Bitbucket and Codeberg, reading another repository of an accepted owner does not by itself hide your branch or issue." : ""}\n\nProject access lets members exchange encrypted direct messages in fresh conversations. The first exchange with another member limits that conversation to the shared project. A message can wake an idle agent but grants no tool permissions. By default, other people need your permission once per project, shared across verified devices. Your own agents can wake it automatically. Review messages and settings in /mesh inbox. This machine trusts the relay for each member's first device and checks that a trusted device of theirs vouches for each additional one.`,
		);
	});
	if (!joined) return ctx.ui.notify("Not joined.");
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
	// Written anywhere but to a screen, the code would end up in a log, and whoever has it can join as this person.
	needPerson(ctx, "a join code is only shown to a person");
	if (mesh.linkState !== "up") throw new Error(mesh.linkProblem ?? "a code can only be made while the relay is connected. Try again when /mesh says connected");
	const command = `/mesh connect ${await mesh.makeCode()}`;
	await copyToClipboard(command).catch(() => {});
	// Three lines are hard to select over SSH; a file that only this user can read needs no selecting.
	const file = path.join(mesh.root, CODE_FILE);
	const line = `${command}\n`;
	writePrivate(file, line);
	setTimeout(() => {
		try {
			// A later code, of this omp or another, has its own time.
			if (readFileSync(file, "utf8") === line) rmSync(file);
		} catch {
			// Gone already. An error thrown here would end omp.
		}
	}, CODE_MS).unref();
	// `ssh` starts in the home directory.
	const fetched = isInside(file, homeDir()) ? path.relative(homeDir(), file) : file;
	ctx.ui.notify(
		`On your other machine, in omp, within ten minutes:\n\n${command}\n\nIt was also sent to your clipboard, if your terminal allows that. Line breaks picked up in copying do not matter.\nNothing to select: in a terminal on the other machine, ssh <this machine> cat ${fetched} | wl-copy (pbcopy on a Mac), then paste into omp there. Only you can read that file.\nIt works once: pasting it a second time removes the machine that used it first. Whoever has it can join as you.`,
	);
}

/** `/mesh connect` in a conversation on no relay: a No said about this folder is taken back, and the person asked again. */
async function askAgain(pi: ExtensionAPI, mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	const stores = RelayStore.all(mesh.root, () => {});
	const checkout = await checkoutOf(ctx.sessionManager.getCwd());
	const taken = checkout ? stores.map(store => store.reconsider(checkout.root, checkout.repos)).includes(true) : false;
	await catchUp(stores, checkout, currentEnv(), asker(ctx));
	if (isUnused(ctx) && stores.length > 0) await rebind(pi, mesh, ctx);
	if (mesh.store) say(ctx, `This conversation is connected to ${mesh.store.label}.`);
	else if (taken && !isUnused(ctx)) say(ctx, "What you said No to is asked again in the next conversation you start here (/new).");
	else say(ctx, `omp-mesh: ${whyNot(stores, checkout, currentEnv(), mesh.record.relay)}\nA code for another machine is made in a conversation that is connected.`);
}

async function leave(mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	const stores = mesh.store ? [mesh.store] : RelayStore.all(mesh.root, () => {});
	if (stores.length === 0) throw new Error("this machine has not joined a relay, so there is nothing to leave");
	needPerson(ctx, "leaving needs a person to confirm it");
	const store = stores.length === 1 ? stores[0] : await choose(stores, ctx);
	if (!store) return;
	const { label } = store;
	if (!(await ctx.ui.confirm(`Leave ${label}?`, `The relay stops accepting this machine's key, and this machine forgets it. Joining again needs a new code.`))) return;
	const { member, deviceName } = store.settings;
	// The connection goes first: the relay would otherwise close it as that of a removed machine.
	if (mesh.store?.settings.key === store.settings.key) mesh.leaveRelay();
	else store.forget();
	rmSync(path.join(mesh.root, CODE_FILE), { force: true });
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
	return `omp-mesh: this conversation is not connected. ${whyNot(stores, checkout, currentEnv(), mesh.record.relay)}\n${versionText()} ${HELP}`;
}

/** `/mesh take`: what waits comes in now, without a prompt. */
async function take(mesh: Mesh, ctx: ExtensionCommandContext): Promise<void> {
	if (!mesh.store) throw new Error("this conversation is not connected, so nothing waits for it");
	const taken = await mesh.take();
	if (taken > 0) say(ctx, `${taken} message(s) are on their way into this conversation.`);
	else if (mesh.inbox?.count) say(ctx, "Nothing came in. Inbox messages need your decision in /mesh inbox.");
	else say(ctx, mesh.waiting ? "Nothing could be let in just now. /mesh shows what waits." : "Nothing waits for this conversation.");
}

/** Every message that waits, oldest first: with its text where it is known here, and by what the relay says of the rest. */
function waitingLines(mesh: Mesh): string[] {
	const here = mesh.pending();
	const known = new Set(here.map(one => one.delivery));
	const away = mesh.waitingAtRelay().filter(one => !known.has(one.delivery));
	const listed = [
		...here.map(({ from, age_s, text, limited }) => ({ from, age_s, rest: `${limited ? ` (waits ${WHY.rate})` : ""}: ${text}` })),
		...away.map(({ from, age_s, why }) => ({ from, age_s, rest: ` (waits ${WHY[why]}), still at the relay` })),
	].sort((a, b) => b.age_s - a.age_s);
	// The relay names only so many, and an older one names none.
	const more = Math.max(0, mesh.waiting - listed.length);
	const count = listed.length + more;
	if (count === 0) return [];
	return [
		`${mesh.waitingLine(count)}. /mesh take lets them in now.`,
		...listed.map(({ from, age_s, rest }) => `  from ${from}, ${age_s < 3600 ? `${Math.floor(age_s / 60)} min` : `${Math.floor(age_s / 3600)} h`} ago${rest}`),
		...(more ? [`  and ${more} more at the relay`] : []),
	];
}

/** One entry of what a conversation works on, for the person, who may read every name. */
function workLine(mesh: Mesh, item: WorkItem): string {
	const { claimed, issue, paths, since_s } = item;
	const { repo } = mesh.known({ repo: item.repo, paths: [] });
	const files = paths.slice(0, 10).map(file => (file === "." ? "the whole repository" : file));
	const what = [...(issue === undefined ? [] : [`#${issue}`]), ...(files.length > 0 ? [files.join(", ") + (paths.length > files.length ? ` and ${paths.length - files.length} more` : "")] : [])];
	return `${claimed ? "claimed" : "changed"} ${what.join(": ")}${repo ? ` in ${repo}` : ""}, ${claimed ? "" : "last "}${since_s < 3600 ? `${Math.floor(since_s / 60)} min` : `${Math.floor(since_s / 3600)} h`} ago`;
}

function projectMessages(mesh: Mesh, addresses?: readonly string[]): string {
	if (mesh.peerMailEnabled()) {
		return addresses?.length
			? `Project messages: encrypted direct messages to ${addresses.join(", ")}.`
			: "Project messages: no verified address for another member yet. Check that both members have access to the same project and have connected a vouched machine with an updated plugin and relay.";
	}
	const reason = mesh.peerPolicyBlock();
	const next = "Start a fresh conversation with /new in the shared project's checkout.";
	switch (reason) {
		case "memory":
			return `Project messages need memory.backend set to off and autolearn.enabled set to false. ${next}`;
		case "provider":
			return `Project messages need models without request overrides that can add tools or outside context. Check the active model and its fallbacks. ${next}`;
		case "unavailable":
			return `Project messages are unavailable because omp-mesh could not verify this session's settings. ${next}`;
		default:
			return `Project messages are unavailable in this conversation. ${next}`;
	}
}

function describe(mesh: Mesh, store: RelayStore): string {
	const { record, linkState = "connecting" } = mesh;
	const { member, deviceName } = store.settings;
	const roster = mesh.roster("person");
	const identity = mesh.address ?? `${member} (${deviceName})`;
	const headline = linkState === "up" && mesh.vouched && roster?.joined.length === 0
		? `relay connected as ${identity}; no project access for this conversation`
		: `${STATES[linkState]} as ${identity}`;
	const lines = [`${store.label}: ${headline}`];
	// The link words a problem to go on within a sentence; here it stands as its own.
	const problem = mesh.linkProblem;
	if (problem) lines.push(`${problem.charAt(0).toUpperCase()}${problem.slice(1)}${problem.endsWith(".") ? "" : "."}`);
	if (!mesh.vouched) lines.push(`Not vouched for: ${UNVOUCHED}.`);
	if (record.held) lines.push(`This conversation ${holdText(record.held)}: others see no branch or issue of it, and nothing of it is counted.`);
	if (linkState === "up" && mesh.vouched)
		lines.push(mesh.inbox ? `/mesh inbox: ${mesh.inbox.count} message(s). Preview, decide, change settings or revoke allowances.` : "The relay needs an update for the inbox and project messages.");
	if (mesh.inbox && roster?.joined.length) {
		lines.push(projectMessages(mesh, roster.peerMail));
		const blocked = mesh.unverifiedMembers();
		if (blocked.length) lines.push(`Could not verify all machines for ${blocked.join(", ")}. Those machines cannot receive your messages. Check the enrollment with the member. If all known machines were lost, see /mesh help for recovery.`);
	}
	const file = path.join(store.dir, "relay.json");
	if (store.maxRunsPerHour !== undefined) lines.push(`Messages from your own agents may start or join at most ${store.maxRunsPerHour} run(s) an hour in a conversation here, as you set in ${file}; more wait until there is room.`);
	if (store.ignoredLimit !== undefined) lines.push(`There is no limit on runs from your own agents here: maxRunsPerHour is ${store.ignoredLimit} in ${file}, and only a whole number from 1, without quotes, sets one.`);
	lines.push(...waitingLines(mesh));
	const own = mesh.work();
	if (own.length > 0) lines.push("Your other agents see of this conversation:", ...own.map(item => `  ${workLine(mesh, item)}`));
	const numbers = mesh.numbers();
	if (numbers) lines.push(numbers);
	lines.push(versionText());
	if (mesh.relayUpdate) lines.push(`Relay update available: omp-mesh ${mesh.relayUpdate} (open the console's Health page to update).`);
	for (const { project, peers } of roster?.joined ?? []) {
		lines.push("", peers.length ? project : `${project}: nobody else here yet`);
		for (const peer of peers) {
			lines.push(`  ${peer.member}${peer.conversations.length ? "" : "  not there"}`);
			for (const { address, state, branch, issue, mail, work = [] } of peer.conversations) {
				const readOnly = peer.member !== member && !mail ? "  (presence only)" : "";
				lines.push(`    ${address}  ${state}${branch ? `  ${branch}` : ""}${issue ? `  #${issue.number}` : ""}${readOnly}`);
				if (peer.member === member) lines.push(...work.map(item => `      ${workLine(mesh, item)}`));
			}
		}
	}
	const landed = mesh.landed().slice(0, 5);
	if (landed.length) {
		lines.push("", "The last messages to you, and what became of them:");
		for (const { from, by, minutesAgo, outcome } of landed)
			lines.push(`  from ${from}: ${OUTCOMES[outcome]} ${by}${by === mesh.address ? " (here)" : ""}, ${minutesAgo < 60 ? `${minutesAgo} min` : `${Math.floor(minutesAgo / 60)} h`} ago`);
		lines.push("A machine you do not know? Have whoever runs the relay remove it.");
	}
	return lines.join("\n");
}
