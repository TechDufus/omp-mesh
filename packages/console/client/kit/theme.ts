// Adapted from omp-stats' useSystemTheme (MIT, Stencil Labs, Inc.; see LICENSE).
import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";

/** `boot.ts` reads the same key. */
const STORAGE_KEY = "omp-mesh-theme";

function readStored(): ThemePreference {
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		return stored === "light" || stored === "dark" ? stored : "system";
	} catch {
		return "system";
	}
}

let preference: ThemePreference = readStored();
const listeners = new Set<() => void>();

function applyDom(next: ThemePreference): void {
	if (next === "system") delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = next;
}

/** `system` sets nothing: the style sheet then follows the system by itself. */
function setThemePreference(next: ThemePreference): void {
	preference = next;
	try {
		if (next === "system") localStorage.removeItem(STORAGE_KEY);
		else localStorage.setItem(STORAGE_KEY, next);
	} catch {}
	applyDom(next);
	for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
	window.addEventListener("storage", event => {
		if (event.key !== STORAGE_KEY) return;
		const next = readStored();
		if (next === preference) return;
		preference = next;
		applyDom(next);
		for (const listener of listeners) listener();
	});
}

function subscribe(callback: () => void): () => void {
	listeners.add(callback);
	return () => listeners.delete(callback);
}

export function useThemePreference(): [ThemePreference, (next: ThemePreference) => void] {
	return [useSyncExternalStore(subscribe, () => preference), setThemePreference];
}
