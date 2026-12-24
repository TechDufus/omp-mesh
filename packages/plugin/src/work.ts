/**
 * What this conversation and the person's others work on: the files each has changed, and what each claimed (D57). It is
 * advice: it blocks nothing and grants nothing.
 */
import { HOUR, type Issue, MAX_WORK, MAX_WORK_PATHS, type WorkItem } from "@omp-mesh/protocol";

/** A change this old no longer says that somebody is at work on the file. */
const CHANGED_MS = 4 * HOUR;
/** Most of a status, as JSON, that says what is worked on: the whole frame has to fit the relay's limit. */
const WORK_BYTES = 16 * 1024;
/** Two that began this close together may each see the other as the later one: then their addresses decide. */
const SAME_MOMENT_S = 5;
export const MAX_CLAIMS = 10;
export const MAX_CLAIM_PATHS = 20;

/** What an agent said it will work on, in one repository. */
export interface Claim {
	repo: string;
	issue?: number;
	paths: string[];
	at: number;
}

/** Another conversation of the same person, as the relay lists it. */
export interface Other {
	address: string;
	work: readonly WorkItem[];
	idle_s?: number;
}

/** Somebody else's work that meets this conversation's. */
export interface Meeting {
	address: string;
	item: WorkItem;
	idle_s?: number;
}

/** Whether two paths of one repository can mean the same file; `.` is all of it. */
export function overlap(a: string, b: string): boolean {
	return a === b || a === "." || b === "." || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

const meets = (item: Pick<WorkItem, "repo" | "issue" | "paths">, own: Pick<Claim, "repo" | "issue" | "paths">): boolean =>
	item.repo === own.repo && ((own.issue !== undefined && item.issue === own.issue) || item.paths.some(path => own.paths.some(mine => overlap(path, mine))));

export class Work {
	/** The files changed here, the latest last. `root`: the checkout each is in. */
	readonly #changed = new Map<string, { repo: string; path: string; root: string; at: number }>();
	#claims: Claim[] = [];
	#others: readonly Other[] = [];
	/** Who was said to be at work on a file already, in the run going on. */
	readonly #noted = new Set<string>();
	/** Claims of others that were told, by who has them and what they are. */
	readonly #told = new Set<string>();
	/** Who has worked on what is claimed here, for the time it is released. */
	readonly #ran = new Map<Claim, Set<string>>();

	get claims(): readonly Claim[] {
		return this.#claims;
	}

	/** What was claimed before omp was closed. */
	restore(claims: readonly Claim[]): void {
		this.#claims = [...claims];
	}

	/** Whether this is the first claim-less change in a repository somebody else is at work in. */
	unannounced(repo: string): boolean {
		return !this.#claims.some(claim => claim.repo === repo) && ![...this.#changed.values()].some(file => file.repo === repo) && this.#others.some(({ work }) => work.some(item => item.repo === repo));
	}

	/**
	 * A file is about to be changed here. `met`: who else is at work on it, each once a run. `unsaid` takes back that they
	 * were named, for a note that never reached the agent; `undo` also that the file was changed.
	 */
	changing(repo: string, path: string, root: string): { met: Meeting[]; unsaid: () => void; undo: () => void } {
		const key = `${repo} ${path}`;
		const before = this.#changed.get(key);
		const change = { repo, path, root, at: Date.now() };
		this.#changed.delete(key);
		this.#changed.set(key, change);
		const met = this.#meeting({ repo, paths: [path] }).filter(({ address }) => !this.#noted.has(address));
		for (const { address, item } of met) {
			this.#noted.add(address);
			// The note says it: the same claim is no news after that.
			if (item.claimed) this.#told.add(named(address, item));
		}
		const unsaid = () => {
			for (const { address } of met) this.#noted.delete(address);
		};
		return {
			met,
			unsaid,
			undo: () => {
				unsaid();
				if (this.#changed.get(key) !== change) return;
				if (before) this.#changed.set(key, before);
				else this.#changed.delete(key);
			},
		};
	}

	runStarted(): void {
		this.#noted.clear();
	}

	/** Whether these fit beside the claims there are; one made again takes no more room. */
	fits(claims: readonly Omit<Claim, "at">[]): boolean {
		return this.#claims.length + claims.filter(claim => !this.#claims.some(one => same(one, claim))).length <= MAX_CLAIMS;
	}

	/** Adds a claim, unless it is there already, and says who else is at work on the same. */
	claim(claim: Omit<Claim, "at">): Meeting[] {
		if (!this.#claims.some(one => same(one, claim))) this.#claims.push({ ...claim, at: Date.now() });
		const met = this.#meeting(claim);
		// The answer names them: no need to tell the same again.
		for (const { address, item } of met) this.#told.add(named(address, item));
		return met;
	}

	/**
	 * Takes back the claims that name this issue or one of these paths, or all of them, and says who worked on the same
	 * meanwhile. An issue without a repository is that number in any: the agent may be at work in another one by now.
	 */
	release(which?: { repo?: string; issue?: number; paths: readonly string[] }): { released: Claim[]; ran: string[] } {
		const released = this.#claims.filter(
			claim =>
				which === undefined ||
				((which.repo === undefined || claim.repo === which.repo) && ((which.issue !== undefined && claim.issue === which.issue) || which.paths.some(path => claim.paths.includes(path)))),
		);
		this.#claims = this.#claims.filter(claim => !released.includes(claim));
		const ran = new Set(released.flatMap(claim => [...(this.#ran.get(claim) ?? [])]));
		for (const claim of released) this.#ran.delete(claim);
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

	/** What the relay is told of this conversation, claims first; what does not fit is left out from the end. */
	items(): WorkItem[] {
		const ago = (at: number) => Math.max(0, Math.floor((Date.now() - at) / 1000));
		const changed = new Map<string, { paths: string[]; at: number }>();
		for (const { repo, path, at } of [...this.#changed.values()].reverse()) {
			const files = changed.get(repo) ?? { paths: [], at };
			if (files.paths.length < MAX_WORK_PATHS) files.paths.push(path);
			changed.set(repo, files);
		}
		const items: WorkItem[] = [
			...this.#claims.map(({ repo, issue, paths, at }) => ({ repo, claimed: true, since_s: ago(at), ...(issue === undefined ? {} : { issue }), paths })),
			...[...changed].map(([repo, { paths, at }]) => ({ repo, claimed: false, since_s: ago(at), paths })),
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
	 * `later`: one of the two is to ask, and both have to see it the same way. `issue` is the one it is seen on, `self` its
	 * address.
	 */
	learn(others: readonly Other[], issue: Issue | undefined, self = ""): (Meeting & { later: boolean })[] {
		this.#others = others;
		for (const claim of this.#claims) {
			const met = this.#meeting(claim).map(({ address }) => address);
			if (met.length > 0) this.#ran.set(claim, new Set([...(this.#ran.get(claim) ?? []), ...met]));
		}
		const own: (Pick<WorkItem, "repo" | "issue" | "paths"> & { since_s?: number })[] = [...this.items(), ...(issue ? [{ repo: issue.repo, issue: issue.number, paths: [] }] : [])];
		const there = new Set<string>();
		const news = others.flatMap(({ address, work, idle_s }) =>
			work.flatMap(item => {
				if (!item.claimed) return [];
				const name = named(address, item);
				there.add(name);
				const mine = own.filter(one => meets(item, one));
				if (this.#told.has(name) || mine.length === 0) return [];
				this.#told.add(name);
				// Since when it is on an issue by its branch is not known: longer than a claim that is only seen now.
				const before = Math.max(...mine.map(one => one.since_s ?? Number.POSITIVE_INFINITY)) - item.since_s;
				return [{ address, item, idle_s, later: Math.abs(before) <= SAME_MOMENT_S ? self < address : before > 0 }];
			}),
		);
		// One that was given up and is made again is news again. Somebody who is not listed, or with nothing, may just be
		// coming back after the relay or their connection was gone.
		const shown = new Set(others.filter(({ work }) => work.length > 0).map(({ address }) => address));
		for (const name of this.#told) if (!there.has(name) && shown.has(JSON.parse(name)[0])) this.#told.delete(name);
		return news;
	}

	#meeting(own: Pick<Claim, "repo" | "issue" | "paths">): Meeting[] {
		return this.#others.flatMap(({ address, work, idle_s }) => {
			// A claim says more than a changed file does.
			const item = work.filter(one => meets(one, own)).sort((a, b) => Number(b.claimed) - Number(a.claimed))[0];
			return item ? [{ address, item, idle_s }] : [];
		});
	}
}

const same = (a: Omit<Claim, "at">, b: Omit<Claim, "at">): boolean => a.repo === b.repo && a.issue === b.issue && a.paths.join("\n") === b.paths.join("\n");

const named = (address: string, { repo, claimed, issue, paths }: WorkItem): string => JSON.stringify([address, repo, claimed, issue, paths]);
