// Adapted from omp-stats' useSystemTheme (MIT, Stencil Labs, Inc.; see LICENSE).
import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";

/** `boot.ts` reads the same key. */
const STORAGE_KEY = "omp-mesh-theme";

const stored = localStorage.getItem(STORAGE_KEY);
let preference: ThemePreference = stored === "light" || stored === "dark" ? stored : "system";
const listeners = new Set<() => void>();

/** `system` sets nothing: the style sheet then follows the system by itself. */
function setThemePreference(next: ThemePreference): void {
	preference = next;
	if (next === "system") {
		localStorage.removeItem(STORAGE_KEY);
		delete document.documentElement.dataset.theme;
	} else {
		localStorage.setItem(STORAGE_KEY, next);
		document.documentElement.dataset.theme = next;
	}
	for (const listener of listeners) listener();
}

function subscribe(callback: () => void): () => void {
	listeners.add(callback);
	return () => listeners.delete(callback);
}

export function useThemePreference(): [ThemePreference, (next: ThemePreference) => void] {
	return [useSyncExternalStore(subscribe, () => preference), setThemePreference];
}
