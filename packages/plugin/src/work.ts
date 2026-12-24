/**
 * What this conversation and the person's others work on: the files each has changed, and what each claimed (D57). It is
 * advice: it blocks nothing and grants nothing.
 */
import { HOUR, type Issue, MAX_WORK, MAX_WORK_PATHS, MINUTE, type WorkItem } from "@omp-mesh/protocol";

/** A change this old no longer says that somebody is at work on the file. */
const CHANGED_MS = 4 * HOUR;
/** Most of a status, as JSON, that says what is worked on: the whole frame has to fit the relay's limit. */
const WORK_BYTES = 16 * 1024;
/** Two that began this close together may each see the other as the later one. What is seen here also takes a moment to reach the others. */
const SAME_MOMENT_MS = 5000;
export const MAX_CLAIMS = 10;
export const MAX_CLAIM_PATHS = 20;

/** What an agent said it will work on, in one repository. */
export interface Claim {
	repo: string;
	issue?: number;
	paths: string[];
	at: number;
	/** The relay could not be asked who else is at work on it: once it can, that is to be told, but for these, whom the answer named. */
	unanswered?: string[];
}

/** A file that was changed here, in the checkout at `root`, last at that time. */
export interface Change {
	repo: string;
	path: string;
	root: string;
	at: number;
}

/** Another conversation of the same person, as the relay lists it. */
export interface Other {
	address: string;
	/** With one that is not claimed and has an issue for the branch it is on: since when is not known. */
	work: readonly WorkItem[];
	idle_s?: number;
}

/** Somebody else's work that meets this conversation's: of its paths only those that do. */
export interface Meeting {
	address: string;
	item: WorkItem;
	idle_s?: number;
}

/** Whether two paths of one repository can mean the same file; `.` is all of it. */
export function overlap(a: string, b: string): boolean {
	return a === b || a === "." || b === "." || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** What a claim or a change is about. */
type About = Pick<Claim, "repo" | "issue" | "paths">;

const meets = (item: About, own: About): boolean =>
	item.repo === own.repo && ((own.issue !== undefined && item.issue === own.issue) || item.paths.some(path => own.paths.some(mine => overlap(path, mine))));

/** An item with only the paths that meet one of these. Its issue stays, to say what it is for. */
const meeting = (item: WorkItem, own: readonly About[]): WorkItem => ({ ...item, paths: item.paths.filter(path => own.some(one => meets({ repo: item.repo, paths: [path] }, one))) });

/** The issue and each path by itself: that is how two meet, are told of and are released. */
const parts = ({ repo, issue, paths }: About): About[] => [...(issue === undefined ? [] : [{ repo, issue, paths: [] }]), ...paths.map(path => ({ repo, paths: [path] }))];

const named = ({ repo, issue, paths }: About, address = ""): string => JSON.stringify([address, repo, issue ?? paths[0]]);

/**
 * Files changed about as long ago are told together, by how long before the latest that was: up to 10 minutes, 30, 70 and
 * so on. So the time beside a file is about its own, and a few entries hold all of a repository.
 */
const period = (before: number): number => Math.floor(Math.log2(Math.max(0, before) / (10 * MINUTE) + 1));

/** Adds a name; whether it was not in there. */
const add = (names: Set<string>, name: string): boolean => names.size < names.add(name).size;

export class Work {
	/** The files changed here, the latest last. `since`: when it was changed first. */
	readonly #changed = new Map<string, Change & { since: number }>();
	/** The times during which the others may not have seen this conversation. */
	readonly #unseen: { from: number; to: number }[] = [];
	#claims: Claim[] = [];
	#others: readonly Other[] = [];
	/** Repositories in which the agent was told that it can claim. */
	readonly #hinted = new Set<string>();
	/** Files and folders of others that were said to be theirs already, in the run going on. */
	readonly #noted = new Set<string>();
	/** What others claimed and was told, by who has it. */
	readonly #told = new Set<string>();
	/** Who has worked on what is claimed here, for the time it is released. */
	readonly #ran = new Map<string, Set<string>>();

	get claims(): readonly Claim[] {
		return this.#claims;
	}

	get changes(): readonly Change[] {
		return [...this.#changed.values()].map(({ repo, path, root, at }) => ({ repo, path, root, at }));
	}

	/** What was claimed and changed before omp was closed. */
	restore(claims: readonly Claim[], changes: readonly Change[] = []): void {
		this.#claims = [...claims];
		for (const change of changes) this.#changed.set(`${change.root}/${change.path}`, { ...change, since: change.at });
	}

	/** The others may not have seen this conversation between these times: it was closed or asleep, or there was no connection. */
	unseen(from: number, to: number): void {
		const last = this.#unseen.at(-1);
		// Still not seen since the same moment.
		if (last?.from === from) last.to = to;
		else this.#unseen.push({ from, to });
	}

	/**
	 * Whether somebody who claimed something at that time was told of what is here `since`. Only the claim's answer names
	 * changed files and a branch, so where it did not, this conversation is the one to ask: nobody else knows of both.
	 */
	#shown(since: number, claimed: number): boolean {
		return since + SAME_MOMENT_MS < claimed && !this.#unseen.some(({ from, to }) => from < claimed && claimed < to + SAME_MOMENT_MS);
	}

	/** The checkouts of a repository in which files were changed. */
	roots(repo: string): string[] {
		return [...new Set([...this.#changed.values()].filter(file => file.repo === repo).map(({ root }) => root))];
	}

	/**
	 * What to say to an agent that changed a file. `met`: who else is at work on it, once a run for each file, and for each
	 * folder they claimed. `hint`: whether to tell it, the `main` one, that it can claim: once, where somebody else is at
	 * work and nothing is claimed here.
	 */
	note(repo: string, path: string, main: boolean): { met: Meeting[]; hint: boolean } {
		const met: Meeting[] = [];
		const first = Math.min(...[...this.#changed.values()].filter(file => file.repo === repo && file.path === path).map(({ since }) => since));
		for (const { address, item, idle_s } of this.#others.flatMap(other => this.#meetings(other, { repo, paths: [path] }))) {
			// Whoever was told of the change when claiming it is the one to ask, and `learn` says so.
			if (item.claimed && this.#shown(first, Date.now() - item.since_s * 1000)) continue;
			const paths = item.paths.filter(theirs => add(this.#noted, named({ repo, paths: [theirs] }, address)));
			if (paths.length === 0) continue;
			met.push({ address, item: { ...item, paths }, idle_s });
			// The note says it: the same claim is no news after that.
			if (item.claimed) for (const part of parts(item)) this.#told.add(named(part, address));
		}
		const hint = main && !this.#claims.some(claim => claim.repo === repo) && this.#others.some(({ work }) => work.some(item => item.repo === repo)) && add(this.#hinted, repo);
		return { met, hint };
	}

	/** A file was changed here. The same file of a repository may be changed in two checkouts. */
	changed(repo: string, path: string, root: string): void {
		const key = `${root}/${path}`;
		const at = Date.now();
		const since = this.#changed.get(key)?.since ?? at;
		this.#changed.delete(key);
		this.#changed.set(key, { repo, path, root, since, at });
	}

	runStarted(): void {
		this.#noted.clear();
	}

	/** Whether these fit beside the claims there are; one made again takes no more room. */
	fits(claims: readonly Omit<Claim, "at">[]): boolean {
		return this.#claims.length + claims.filter(claim => !this.#claims.some(one => same(one, claim))).length <= MAX_CLAIMS;
	}

	/**
	 * Adds a claim, or makes one again, and says who else is at work on the same. Without `current` that may have changed
	 * since the relay last said it, and {@link answers} has the rest.
	 */
	claim(claim: Omit<Claim, "at" | "unanswered">, current = true): Meeting[] {
		const met = this.#others.flatMap(other => this.#meetings(other, claim));
		const made = this.#claims.findIndex(one => same(one, claim));
		const one: Claim = { ...claim, at: this.#claims[made]?.at ?? Date.now(), ...(current ? {} : { unanswered: met.map(({ address }) => address) }) };
		this.#claims.splice(made < 0 ? this.#claims.length : made, 1, one);
		// The answer names them: no need to tell the same again.
		for (const { address, item } of met) if (item.claimed) for (const part of parts(item)) this.#told.add(named(part, address));
		return met;
	}

	/**
	 * Who else is at work on what was claimed while the relay could not be asked, once, for when it can. Not those who
	 * claimed it themselves: of them `learn` tells.
	 */
	answers(): Meeting[] {
		const late = (address: string) => this.#claims.filter(({ unanswered }) => unanswered && !unanswered.includes(address));
		const met = this.#others.flatMap(other => late(other.address).flatMap(claim => this.#meetings(other, claim))).filter(({ item }) => !item.claimed);
		this.#claims = this.#claims.map(({ unanswered: _, ...claim }) => claim);
		return met;
	}

	/**
	 * Takes back an issue with the paths claimed beside it, or only these paths, or everything, and says who worked on the
	 * same meanwhile. An issue without a repository is that number in any: the agent may be at work in another one by now.
	 */
	release(which?: { repo?: string; issue?: number; paths: readonly string[] }): { released: Claim[]; ran: string[] } {
		const released: Claim[] = [];
		const kept: Claim[] = [];
		for (const claim of this.#claims) {
			if (which && which.repo !== undefined && claim.repo !== which.repo) kept.push(claim);
			else if (!which || (which.issue !== undefined && claim.issue === which.issue)) released.push(claim);
			else {
				const gone = claim.paths.filter(path => which.paths.includes(path));
				const left = claim.paths.filter(path => !gone.includes(path));
				if (gone.length > 0) released.push({ repo: claim.repo, paths: gone, at: claim.at });
				if (left.length > 0 || claim.issue !== undefined) kept.push({ ...claim, paths: left });
			}
		}
		this.#claims = kept;
		const ran = new Set(released.flatMap(parts).flatMap(part => [...(this.#ran.get(named(part)) ?? [])]));
		const still = new Set(kept.flatMap(parts).map(part => named(part)));
		for (const name of this.#ran.keys()) if (!still.has(name)) this.#ran.delete(name);
		return { released, ran: [...ran] };
	}

	/** Forgets changes that no longer say anything: too long ago, or in a checkout that is `gone`. */
	forget(gone: (root: string) => boolean): void {
		const roots = new Map<string, boolean>();
		for (const [key, { root, at }] of this.#changed) {
			if (!roots.has(root)) roots.set(root, gone(root));
			if (roots.get(root) || Date.now() - at > CHANGED_MS) this.#changed.delete(key);
		}
	}

	/** What the relay is told of this conversation, claims first, then the latest changes; what does not fit is left out from the end. */
	items(): WorkItem[] {
		const ago = (at: number) => Math.max(0, Math.floor((Date.now() - at) / 1000));
		const files = [...this.#changed.values()].reverse();
		const changed: { repo: string; paths: string[]; at: number }[] = [];
		/** Of each repository and period, the entry that has room. */
		const open = new Map<string, (typeof changed)[number]>();
		const listed = new Set<string>();
		for (const { repo, path, at } of files) {
			const name = named({ repo, paths: [path] });
			if (listed.has(name)) continue;
			listed.add(name);
			const key = `${repo} ${period(files[0].at - at)}`;
			let together = open.get(key);
			if (!together || together.paths.length === MAX_WORK_PATHS) {
				together = { repo, paths: [], at };
				open.set(key, together);
				changed.push(together);
			}
			together.paths.push(path);
		}
		const items: WorkItem[] = [
			...this.#claims.map(({ repo, issue, paths, at }) => ({ repo, claimed: true, since_s: ago(at), ...(issue === undefined ? {} : { issue }), paths })),
			...changed.map(({ repo, paths, at }) => ({ repo, claimed: false, since_s: ago(at), paths })),
		].slice(0, MAX_WORK);
		let left = WORK_BYTES;
		return items.flatMap(item => {
			left -= Buffer.byteLength(JSON.stringify({ ...item, paths: [] }));
			const paths = item.paths.filter(path => left > 0 && (left -= Buffer.byteLength(JSON.stringify(path)) + 1) > 0);
			return left > 0 || paths.length > 0 ? [{ ...item, paths }] : [];
		});
	}

	/**
	 * What the others work on now. Returns claims new to this conversation that meet its own work, and whether theirs came
	 * `later`: one of the two is to ask, and both have to see it the same way. `issue` is the one it is seen on, `since` as
	 * long as is known here, `self` its address.
	 */
	learn(others: readonly Other[], issue: (Issue & { since: number }) | undefined, self = ""): (Meeting & { later: boolean })[] {
		this.#others = others;
		for (const claim of this.#claims) {
			// A change from before the claim says nothing of what was done meanwhile.
			const meanwhile = ({ claimed, since_s }: WorkItem) => claimed || since_s * 1000 <= Date.now() - claim.at;
			for (const part of parts(claim)) {
				const met = others.filter(({ work }) => work.some(item => meets(item, part) && meanwhile(item))).map(({ address }) => address);
				if (met.length > 0) this.#ran.set(named(part), new Set([...(this.#ran.get(named(part)) ?? []), ...met]));
			}
		}
		const own: (About & { since: number; claimed?: boolean })[] = [
			...this.#claims.map(claim => ({ ...claim, claimed: true, since: claim.at })),
			...[...this.#changed.values()].map(({ repo, path, since }) => ({ repo, paths: [path], since })),
			...(issue ? [{ repo: issue.repo, issue: issue.number, paths: [], since: issue.since }] : []),
		];
		const there = new Set<string>();
		const news = others.flatMap(({ address, work, idle_s }) =>
			work.flatMap(theirs => {
				if (!theirs.claimed) return [];
				for (const part of parts(theirs)) there.add(named(part, address));
				const mine = own.filter(one => meets(theirs, one));
				const item = meeting(theirs, mine);
				const names = parts(item).map(part => named(part, address));
				if (mine.length === 0 || names.every(name => this.#told.has(name))) return [];
				for (const name of names) this.#told.add(name);
				const at = Date.now() - item.since_s * 1000;
				// Of two claims both hear, whoever was away meanwhile: the older one goes on, or that of the first address.
				const older = (since: number) => (Math.abs(at - since) <= SAME_MOMENT_MS ? self < address : since < at);
				return [{ address, item, idle_s, later: mine.some(({ claimed, since }) => (claimed ? older(since) : this.#shown(since, at))) }];
			}),
		);
		// One that was given up and is made again is news again. Somebody who is not listed, or with nothing, may just be
		// coming back after the relay or their connection was gone.
		const shown = new Set(others.filter(({ work }) => work.length > 0).map(({ address }) => address));
		for (const name of this.#told) if (!there.has(name) && shown.has(JSON.parse(name)[0])) this.#told.delete(name);
		return news;
	}

	/** What of somebody's work meets `own`, claims first: they say more than a changed file does. */
	#meetings({ address, work, idle_s }: Other, own: About): Meeting[] {
		return work
			.filter(item => meets(item, own))
			.sort((a, b) => Number(b.claimed) - Number(a.claimed))
			.map(item => ({ address, item: meeting(item, [own]), idle_s }));
	}
}

const same = (a: About, b: About): boolean => a.repo === b.repo && a.issue === b.issue && a.paths.join("\n") === b.paths.join("\n");
