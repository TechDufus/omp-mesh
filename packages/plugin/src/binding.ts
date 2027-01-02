import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { getActiveProfile } from "@oh-my-pi/pi-utils";
import { MINUTE, PUBLIC_HOSTS, ownerOf, parseRepo } from "@omp-mesh/protocol";
import type { RelayStore } from "./config";
import { within } from "./late";
import { refreshCatalog } from "./link";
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

/** The omp profile and daemon directory this process runs in; a relay can be pinned to them. */
export interface Env {
	profile?: string;
	daemonDir?: string;
}

export function currentEnv(): Env {
	const profile = getActiveProfile();
	const daemonDir = process.env.OMP_DAEMON_DIR;
	return { ...(profile ? { profile } : {}), ...(daemonDir ? { daemonDir } : {}) };
}

/** Asks the person; undefined when there is nobody to ask. */
export type Confirm = (title: string, message: string) => Promise<boolean | undefined>;

/** How often one relay is asked again because of a repository it does not list. */
const RECHECK_MS = 2 * MINUTE;
/** A new conversation waits this long to hear of projects added since; every tool call and prompt waits with it. */
const REFRESH_MS = 2_000;

/** Whether a relay exists for this process at all: a pinned one does only in its own profile and daemon directory. */
export function existsHere({ profile, daemonDir }: { profile?: string; daemonDir?: string }, env: Env): boolean {
	if (profile !== undefined && profile !== env.profile) return false;
	return daemonDir === undefined || (env.daemonDir !== undefined && path.resolve(daemonDir) === path.resolve(env.daemonDir));
}

/** Asks whether repositories of owners new to the person may connect, and remembers the answer. */
export async function askOwners(store: RelayStore, owners: string[], confirm: Confirm): Promise<void> {
	if (owners.length === 0) return;
	const yes = await confirm(
		`${store.label} now also covers ${owners.join(", ")}`,
		"Connect when you work in the repositories it lists there? This lets this machine connect; it does not give you access to projects. Whoever runs the relay controls which projects you can see. On GitHub, GitLab, Bitbucket and Codeberg, reading another repository of an accepted owner does not by itself hide your branch or issue. If not, this machine stays silent in the newly listed repositories.",
	);
	if (yes === undefined) return;
	store.update(now => (yes ? { owners: [...new Set([...now.owners, ...owners])] } : { declined: [...new Set([...(now.declined ?? []), ...owners])] }));
}

/**
 * Before it is decided where a checkout belongs: when one of its remotes is on no relay's list, the lists are fetched
 * again, and the person is asked about owners of its repositories that a relay named since this machine joined. The
 * request says nothing about the checkout.
 *
 * `recent`: when this process last asked each relay, to ask again only after {@link RECHECK_MS}; a person who asks passes
 * none. It is not written down: opening omp always finds what was added a moment ago.
 */
export async function catchUp(stores: RelayStore[], checkout: Checkout | undefined, env: Env, confirm: Confirm, recent?: Map<string, number>): Promise<void> {
	if (!checkout) return;
	const here = stores.filter(store => existsHere(store.settings, env));
	if (checkout.repos.some(repo => !here.some(store => store.lists(repo)))) {
		const asked = here
			.filter(store => Date.now() - (recent?.get(store.dir) ?? 0) >= RECHECK_MS)
			.map(store => {
				recent?.set(store.dir, Date.now());
				return refreshCatalog(store);
			});
		// An unreachable relay keeps the list it had.
		if (asked.length > 0) await within(Promise.allSettled(asked), REFRESH_MS);
	}
	for (const store of here) {
		const owners = store.newOwners().filter(owner => checkout.repos.some(repo => ownerOf(repo) === owner && store.lists(repo)));
		await askOwners(store, owners, confirm);
	}
}

/** Why the conversation shown now is on no relay, in the words `/mesh` says. `bound`: the relay it belongs to, if any. */
export function whyNot(stores: RelayStore[], checkout: Checkout | undefined, env: Env, bound: string | null): string {
	if (bound !== null) {
		const own = stores.find(store => store.settings.key === bound);
		return own
			? `This conversation belongs to ${own.label}, which is pinned to another omp profile or daemon directory. Open it there.`
			: "This conversation belongs to a relay this machine is no longer on. /mesh connect <code> of that relay connects it again.";
	}
	if (stores.length === 0) return "This machine has not joined a relay. Ask whoever runs one for a code, then: /mesh connect <code>";
	if (!checkout) return "This folder is not a git checkout. omp connects by itself in a checkout of a repository a relay lists.";
	if (checkout.repos.length === 0) return "This checkout has no remote a relay could list.";
	const here = stores.filter(store => existsHere(store.settings, env));
	if (here.length === 0) return "Every relay this machine joined is pinned to another omp profile or daemon directory.";
	const listing = here.filter(store => checkout.repos.some(repo => store.lists(repo)));
	if (listing.length === 0) return `This conversation could not connect for this checkout (${checkout.repos.join(", ")}). Ask whoever runs the relay to check that the repository is on a project and that you have access to it.`;
	const refused = listing.flatMap(store => {
		const { checkouts, declined = [] } = store.settings;
		const owners = [...new Set(checkout.repos.filter(repo => store.lists(repo)).map(ownerOf))].filter(owner => declined.includes(owner));
		return [
			...(owners.length ? [`You said No to ${owners.join(", ")} on ${store.label}.`] : []),
			...(checkouts[checkout.root] === false ? [`You said No to connecting this folder to ${store.label}.`] : []),
		];
	});
	if (refused.length > 0) return `${refused.join(" ")} /mesh connect asks again.`;
	return "This conversation was decided before this folder could connect, and a conversation keeps its relay for life. /new starts one that can.";
}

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
	checkout?: Checkout;
	relays: RelayScope[];
	publicRepos: PublicRepos;
	approved: (relay: string, root: string) => boolean;
	env: Env;
}): Promise<Decision> {
	const checkout = "checkout" in input ? input.checkout : await checkoutOf(input.cwd);
	if (!checkout) return { relay: null };
	const matches: { scope: RelayScope; projects: string[]; repos: Set<string> }[] = [];
	for (const scope of input.relays) {
		if (!existsHere(scope, input.env)) continue;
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
	if (checkout.unclear === "push") why = "it pushes to an address that names no repository (a local folder or a push rewrite)";
	else if (checkout.unclear) why = "its git configuration has a remote or url rewrite that cannot be judged";
	else if (matches.length > 1) why = `its remotes belong to several relays: ${matches.map(match => match.scope.label).join(", ")}`;
	else {
		const unlisted = checkout.repos.filter(repo => !matches[0].repos.has(repo));
		if (unlisted.length > 0) {
			const results = await Promise.all(unlisted.map(repo => input.publicRepos.isPublic(repo)));
			const idx = results.findIndex(ok => !ok);
			if (idx >= 0) {
				const repo = unlisted[idx];
				why = `${checkout.pushRepos.includes(repo) ? `it pushes to ${repo}, which` : repo} is neither a repository of ${matches[0].scope.label} nor verified public`;
			}
		}
	}
	const approved = why === undefined ? matches : matches.filter(match => input.approved(match.scope.key, checkout.root));
	if (approved.length === 1) return { relay: approved[0].scope.key, projects: approved[0].projects, checkout };
	return { relay: null, ask: { relays: matches.map(match => match.scope), checkout, why: why ?? "" } };
}
