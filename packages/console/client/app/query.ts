// Adapted from omp-cloud's dashboard `useQuery` (MIT; see ../kit/LICENSE).
// Upgraded with an in-memory SWR cache (instant route switches when online) and SSE live-push triggers.
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { changed, explain, onClearCache, useLiveRevision, useLiveStream, useStore } from "./store";

export interface Loaded<T> {
	data: T | undefined;
	/** Why the last read failed; the data of an earlier read may still be there. */
	error: string | undefined;
	reload: () => void;
}

/** What the page is reading just now. */
const reading = new Set<Promise<void>>();
const SHOWN_MS = 2000;
const CACHE_MAX = 200;
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { data: unknown; at: number }>();

onClearCache(() => cache.clear());

function cacheGet<T>(key: string): { hit: true; data: T } | { hit: false } {
	const entry = cache.get(key);
	if (!entry) return { hit: false };
	if (Date.now() - entry.at > CACHE_TTL_MS) {
		cache.delete(key);
		return { hit: false };
	}
	return { hit: true, data: entry.data as T };
}

function cachePut(key: string, data: unknown): void {
	if (cache.has(key)) cache.delete(key);
	else if (cache.size >= CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, { data, at: Date.now() });
}

const isHeavyReport = (key: string): boolean => key.includes("report") || key.includes("numbers") || key.startsWith("metrics:");

/** After a change made here: resolves once the page shows what there is now, or two seconds later if that takes longer. */
export async function shown(): Promise<void> {
	// At once, so that every part of the page has begun to read again.
	flushSync(changed);
	await Promise.race([Promise.all(reading), new Promise(done => setTimeout(done, SHOWN_MS))]);
}

/**
 * Reads with `load` when `key` changes, after every change made here, on real-time SSE pushes, and every `everyMs`
 * while the page is visible. Cached keys render instantaneously while revalidating in the background.
 */
export function useLoad<T>(key: string, load: () => Promise<T>, everyMs?: number): Loaded<T> {
	const revision = useStore("revision");
	const offline = useStore("offline");
	const liveStream = useLiveStream();
	const liveRevision = useLiveRevision();
	const liveTrigger = everyMs !== undefined && !isHeavyReport(key) ? liveRevision : 0;
	const [result, setResult] = useState<{ key: string; data?: T; error?: string; fresh: boolean }>(() => {
		if (!offline) {
			const hit = cacheGet<T>(key);
			if (hit.hit) return { key, data: hit.data, fresh: false };
		}
		return { key, fresh: false };
	});
	const [again, setAgain] = useState(0);
	const loader = useRef(load);
	loader.current = load;
	const readRef = useRef<() => void>(() => {});
	const reload = useCallback(() => setAgain(count => count + 1), []);

	useEffect(() => {
		let stale = false;
		let running = false;
		if (!offline) {
			const hit = cacheGet<T>(key);
			if (hit.hit) setResult(prev => (prev.key === key && prev.data === hit.data ? prev : { key, data: hit.data, fresh: false }));
		}
		const read = () => {
			if (running) return;
			running = true;
			const answer = loader.current().then(
				data => {
					running = false;
					cachePut(key, data);
					if (!stale) setResult({ key, data, fresh: true });
				},
				(error: unknown) => {
					running = false;
					if (!stale) {
						// Keep live data already loaded during this mount; drop stale SWR cache if initial revalidation fails.
						setResult(previous => ({
							key,
							data: previous.key === key && previous.fresh ? previous.data : undefined,
							error: explain(error),
							fresh: previous.key === key && previous.fresh,
						}));
					}
				},
			);
			reading.add(answer);
			answer.finally(() => reading.delete(answer));
		};
		readRef.current = read;
		read();
		return () => {
			stale = true;
			readRef.current = () => {};
		};
	}, [key, revision, liveTrigger, again]);

	// Manage fallback polling interval separately so SSE connection changes never trigger duplicate immediate fetches.
	useEffect(() => {
		if (everyMs === undefined) return;
		const interval = offline ? Math.max(everyMs, 15_000) : liveStream && !isHeavyReport(key) ? Math.max(everyMs * 2, 10_000) : everyMs;
		const timer = setInterval(() => {
			if (!document.hidden) readRef.current();
		}, interval);
		return () => clearInterval(timer);
	}, [key, everyMs, offline, liveStream]);

	const current = result.key === key;
	const cached = !offline && !current ? cacheGet<T>(key) : { hit: false as const };
	return { data: current ? result.data : cached.hit ? cached.data : undefined, error: current ? result.error : undefined, reload };
}
