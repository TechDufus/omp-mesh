const MAX_FAILURES = 10;
const WINDOW_MS = 60_000;
/** Sources tracked at once; the one whose last failure is oldest goes first. */
const MAX_SOURCES = 4096;

/**
 * Log lines anyone can cause without saying who they are. Of each kind, the first in a minute is written and the rest
 * are only counted, so that nobody can grow the log as fast as they can connect.
 */
export class QuietLog {
	/** By kind, which is one of a fixed few. */
	readonly #kinds = new Map<string, { since: number; more: number }>();
	readonly #log: (line: string) => void;

	constructor(log: (line: string) => void) {
		this.#log = log;
	}

	say(kind: string, line: string, now: number): void {
		this.flush(now);
		const seen = this.#kinds.get(kind);
		if (seen) seen.more++;
		else {
			this.#kinds.set(kind, { since: now, more: 0 });
			this.#log(line);
		}
	}

	/** Writes the count of every minute that is over. */
	flush(now: number): void {
		for (const [kind, { since, more }] of this.#kinds) {
			if (now - since < WINDOW_MS) continue;
			this.#kinds.delete(kind);
			if (more > 0) this.#log(`${more} more (${kind}) in the minute from ${new Date(since).toISOString()}`);
		}
	}
}

/** Lets through so many a minute from one source, and so many from all of them; holds nothing longer than that. */
export class Throttle {
	#since = Number.NEGATIVE_INFINITY;
	#total = 0;
	readonly #counts = new Map<string, number>();

	constructor(
		readonly perSource: number,
		readonly inAll = Number.POSITIVE_INFINITY,
	) {}

	take(source: string, now: number): boolean {
		if (now - this.#since >= WINDOW_MS) {
			this.#since = now;
			this.#total = 0;
			this.#counts.clear();
		}
		const count = (this.#counts.get(source) ?? 0) + 1;
		// One source over its own limit does not use up what the others share.
		if (count > this.perSource || this.#total >= this.inAll) return false;
		this.#counts.set(source, count);
		this.#total++;
		return true;
	}
}

/** Counts failed enrollments per source address in a sliding window. Successes never count. */
export class SourceLimiter {
	readonly #failures = new Map<string, number[]>();

	#live(source: string, now: number): number[] {
		return (this.#failures.get(source) ?? []).filter(at => at > now - WINDOW_MS);
	}

	/** How long this source has to wait before it may fail again; zero when it need not. */
	blockedFor(source: string, now: number): number {
		const live = this.#live(source, now);
		return live.length >= MAX_FAILURES ? live[live.length - MAX_FAILURES] + WINDOW_MS - now : 0;
	}

	fail(source: string, now: number): void {
		const failures = this.#live(source, now);
		failures.push(now);
		this.#failures.delete(source);
		if (this.#failures.size >= MAX_SOURCES) {
			const oldest = this.#failures.keys().next().value;
			if (oldest !== undefined) this.#failures.delete(oldest);
		}
		this.#failures.set(source, failures);
	}
}
