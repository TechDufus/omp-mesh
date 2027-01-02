// Adapted from omp-cloud's and omp-stats' shell shortcuts (MIT; see ../kit/LICENSE): `g` then a letter jumps to a
// page, `1` `2` `3` choose the period, `/` focuses search, `Cmd/Ctrl+K` opens quick jump. Single keys may be switched off (WCAG 2.1.4).
import { useEffect, useState, useSyncExternalStore } from "react";
import { navigate, type PageId } from "./route";
import { choosePeriod, PERIODS } from "./store";

const KEY = "omp-mesh-shortcuts";
/** How long after `g` the letter still counts. */
const CHORD_MS = 1200;

function readEnabled(): boolean {
	try {
		return localStorage.getItem(KEY) !== "off";
	} catch {
		return true;
	}
}

let enabled = readEnabled();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useShortcutsSetting(): [boolean, (on: boolean) => void] {
	return [
		useSyncExternalStore(subscribe, () => enabled),
		on => {
			enabled = on;
			try {
				if (on) localStorage.removeItem(KEY);
				else localStorage.setItem(KEY, "off");
			} catch {}
			for (const listener of listeners) listener();
		},
	];
}

/** Keys typed into a field, or meant for an open dialog, are theirs. */
function taken(event: KeyboardEvent): boolean {
	if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.repeat) return true;
	const target = event.target;
	// A box or a choice takes no typing, so the keys still work after one was ticked.
	if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input:not([type=checkbox], [type=radio]), textarea, select"))) return true;
	return document.querySelector("dialog[open]") !== null;
}

/** `pages`: the letter of each page the reader may open. `period`: whether the page shows numbers over a period. Returns whether `g` chord is awaiting its second key. */
export function useShortcuts(pages: ReadonlyMap<string, PageId>, period: boolean, onPalette?: () => void): boolean {
	const [on] = useShortcutsSetting();
	const [chord, setChord] = useState(false);
	useEffect(() => {
		let pending = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const clearChord = () => {
			pending = 0;
			clearTimeout(timer);
			timer = undefined;
			setChord(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k" && onPalette) {
				if (document.querySelector("dialog[open]") !== null) return;
				event.preventDefault();
				clearChord();
				onPalette();
				return;
			}
			if (!on || taken(event)) return;
			const key = event.key.toLowerCase();
			if (pending && Date.now() - pending < CHORD_MS) {
				clearChord();
				const page = pages.get(key);
				if (page) {
					event.preventDefault();
					navigate(`#/${page}`);
				}
				return;
			}
			if (key === "g") {
				pending = Date.now();
				setChord(true);
				clearTimeout(timer);
				timer = setTimeout(clearChord, CHORD_MS);
				return;
			}
			if (key === "/") {
				const search = document.querySelector<HTMLInputElement>('main input[type="search"]');
				if (search) {
					event.preventDefault();
					search.focus();
					search.select();
				}
				return;
			}
			const days = period ? PERIODS[Number(key) - 1] : undefined;
			if (days !== undefined) {
				event.preventDefault();
				choosePeriod(days);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("keydown", onKey);
		};
	}, [on, pages, period, onPalette]);
	return chord;
}
