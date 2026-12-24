/** Work that nobody waits for longer than it may take. It goes on all the same. */
export const LATE = Symbol("late");

/** `work`, or {@link LATE} when it is not done within `ms`. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
	const late = Promise.withResolvers<typeof LATE>();
	const timer = setTimeout(late.resolve, ms, LATE);
	try {
		return await Promise.race([work, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}
