// A list read page by page, newest first. Older pages are read once; only the newest is read again.
import { useState } from "react";
import { useLoad } from "./query";
import { explain } from "./store";

interface Page<T, C> {
	items: readonly T[];
	/** Where the next older page starts; absent at the end. */
	next?: C;
}

export function usePaged<T, C>(key: string, read: (before?: C) => Promise<Page<T, C>>, idOf: (item: T) => string | number, everyMs?: number) {
	const newest = useLoad(key, () => read(), everyMs);
	const [earlier, setEarlier] = useState<Page<T, C> & { key: string }>();
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();

	let data = newest.data;
	if (data && earlier?.key === key) {
		const fresh = new Set(data.items.map(idOf));
		// Without one in common, more arrived than a page holds: what was read before no longer follows on.
		if (earlier.items.some(item => fresh.has(idOf(item)))) {
			data = { items: [...data.items, ...earlier.items.filter(item => !fresh.has(idOf(item)))], next: earlier.next };
		}
	}

	const older = () => {
		if (busy || data?.next === undefined) return;
		const have = data.items;
		setBusy(true);
		setProblem(undefined);
		read(data.next).then(
			page => {
				setEarlier({ key, items: [...have, ...page.items], next: page.next });
				setBusy(false);
			},
			(cause: unknown) => {
				setProblem(explain(cause));
				setBusy(false);
			},
		);
	};

	return { data, error: newest.error, reload: newest.reload, older, busy, problem };
}
