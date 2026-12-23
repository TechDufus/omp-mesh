const MAX_FAILURES = 10;
const WINDOW_MS = 60_000;
/** Sources tracked at once; the one whose last failure is oldest goes first. */
const MAX_SOURCES = 4096;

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
