// Adapted from omp-cloud's dashboard `useQuery` (MIT; see ../kit/LICENSE).
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { changed, explain, useStore } from "./store";

export interface Loaded<T> {
	data: T | undefined;
	/** Why the last read failed; the data of an earlier read may still be there. */
	error: string | undefined;
	reload: () => void;
}

/** What the page is reading just now. */
const reading = new Set<Promise<void>>();
const SHOWN_MS = 2000;

/** After a change made here: resolves once the page shows what there is now, or two seconds later if that takes longer. */
export async function shown(): Promise<void> {
	// At once, so that every part of the page has begun to read again.
	flushSync(changed);
	await Promise.race([Promise.all(reading), new Promise(done => setTimeout(done, SHOWN_MS))]);
}

/**
 * Reads with `load` when `key` changes, after every change made here, and every `everyMs` while the page is visible.
 * What was read for another key is never shown; a slow read is not overtaken by the next one.
 */
export function useLoad<T>(key: string, load: () => Promise<T>, everyMs?: number): Loaded<T> {
	const revision = useStore("revision");
	const [result, setResult] = useState<{ key: string; data?: T; error?: string }>({ key });
	const [again, setAgain] = useState(0);
	const loader = useRef(load);
	loader.current = load;
	const reload = useCallback(() => setAgain(count => count + 1), []);

	useEffect(() => {
		let stale = false;
		let running = false;
		const read = () => {
			if (running) return;
			running = true;
			const answer = loader.current().then(
				data => {
					running = false;
					if (!stale) setResult({ key, data });
				},
				(error: unknown) => {
					running = false;
					if (!stale) setResult(previous => ({ key, data: previous.key === key ? previous.data : undefined, error: explain(error) }));
				},
			);
			reading.add(answer);
			answer.finally(() => reading.delete(answer));
		};
		read();
		const timer = everyMs === undefined ? undefined : setInterval(() => document.hidden || read(), everyMs);
		return () => {
			stale = true;
			clearInterval(timer);
		};
	}, [key, revision, again, everyMs]);

	const current = result.key === key;
	return { data: current ? result.data : undefined, error: current ? result.error : undefined, reload };
}
