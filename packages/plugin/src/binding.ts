import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { PUBLIC_HOSTS, ownerOf, parseRepo } from "@omp-mesh/protocol";
import type { PublicRepos } from "./public";
import { type Checkout, checkoutOf } from "./repos";
import type { SessionRecord, Sessions } from "./sessions";

export interface RelayScope {
	key: string;
	label: string;
	owners: string[];
	/** repository -> project names */
	repos: Record<string, string[]>;
	profile?: string;
	daemonDir?: string;
}

export type Decision = { relay: string; projects: string[]; checkout: Checkout } | { relay: null; ask?: { relays: RelayScope[]; checkout: Checkout; why: string } };

/** The id in a session file's header; undefined for a file that is no readable session. */
export function sessionIdOfFile(file: string): string | undefined {
	const buffer = Buffer.alloc(65536);
	let length: number;
	try {
		const handle = openSync(file, "r");
		try {
			length = readSync(handle, buffer, 0, buffer.length, 0);
		} finally {
			closeSync(handle);
		}
	} catch {
		return undefined;
	}
	// The header is the first entry, after the fixed-width title line when there is one.
	for (const line of buffer.toString("utf8", 0, length).split("\n", 3)) {
		try {
			const entry: unknown = JSON.parse(line);
			if (typeof entry === "object" && entry !== null && "type" in entry && entry.type === "session" && "id" in entry && typeof entry.id === "string") return entry.id;
		} catch {}
	}
	return undefined;
}

/** `undefined`: a fresh conversation, decide now. */
export function inheritedRecord(input: { sessionId: string; parentSession?: string; own?: SessionRecord; sessions: Sessions; hasHistory: boolean }): SessionRecord | undefined {
	const indexed = input.sessions.get(input.sessionId);
	const own = input.own ?? indexed;
	// A hold is never lost to an older copy of the record.
	if (own) return own.held || !indexed?.held ? own : { ...own, held: indexed.held };
	const parent = input.parentSession;
	if (parent === undefined) return input.hasHistory ? { relay: null } : undefined;
	let id: string | undefined = parent;
	if (parent.includes("/") || parent.endsWith(".jsonl")) id = sessionIdOfFile(parent) ?? /_([0-9a-f-]{16,})\.jsonl$/i.exec(path.basename(parent))?.[1];
	return (id === undefined ? undefined : input.sessions.get(id)) ?? { relay: null };
}

export async function decide(input: {
	cwd: string;
	relays: RelayScope[];
	publicRepos: PublicRepos;
	approved: (relay: string, root: string) => boolean;
	env: { profile?: string; daemonDir?: string };
}): Promise<Decision> {
	const checkout = await checkoutOf(input.cwd);
	if (!checkout) return { relay: null };
	const { env } = input;
	const matches: { scope: RelayScope; projects: string[]; repos: Set<string> }[] = [];
	for (const scope of input.relays) {
		if (scope.profile !== undefined && scope.profile !== env.profile) continue;
		if (scope.daemonDir !== undefined && (env.daemonDir === undefined || path.resolve(scope.daemonDir) !== path.resolve(env.daemonDir))) continue;
		// Written as `ownerOf` writes an owner of the same host.
		const owners = new Set(scope.owners.map(owner => (PUBLIC_HOSTS[owner.split("/", 1)[0].toLowerCase()] === true ? owner.toLowerCase() : owner)));
		const projects = new Set<string>();
		const repos = new Set<string>();
		for (const [listed, names] of Object.entries(scope.repos)) {
			const repo = parseRepo(listed) ?? listed;
			if (!checkout.repos.includes(repo) || !owners.has(ownerOf(repo))) continue;
			repos.add(repo);
			for (const name of names) projects.add(name);
		}
		if (repos.size > 0) matches.push({ scope, projects: [...projects], repos });
	}
	if (matches.length === 0) return { relay: null };

	let why: string | undefined;
	if (checkout.unclear) why = "its git configuration has a remote, include or url rewrite that cannot be judged";
	else if (matches.length > 1) why = `its remotes belong to several relays: ${matches.map(match => match.scope.label).join(", ")}`;
	else {
		for (const repo of checkout.repos) {
			if (matches[0].repos.has(repo) || (await input.publicRepos.isPublic(repo))) continue;
			why = `${repo} is neither a repository of ${matches[0].scope.label} nor verified public`;
			break;
		}
	}
	const approved = why === undefined ? matches : matches.filter(match => input.approved(match.scope.key, checkout.root));
	if (approved.length === 1) return { relay: approved[0].scope.key, projects: approved[0].projects, checkout };
	return { relay: null, ask: { relays: matches.map(match => match.scope), checkout, why: why ?? "" } };
}
