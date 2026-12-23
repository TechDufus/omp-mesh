// Adapted from omp-cloud's dashboard hash router (MIT; see ../kit/LICENSE).
import { CONSOLE_PAGES } from "@omp-mesh/api";
import { useSyncExternalStore } from "react";

export type PageId = (typeof CONSOLE_PAGES)[number];

export interface Route {
	page: PageId;
	/** The one thing shown, as in `#/people/<id>`. */
	id?: string;
	/** Filters carried in the address, as in `#/audit?person=<id>`. */
	query: URLSearchParams;
}

/** `undefined` when the address names no page: the caller then shows the one that fits who is signed in. */
export function parseRoute(hash: string): Route | undefined {
	const [path, search] = hash.split("?");
	const [, first, second] = path.split("/");
	const page = CONSOLE_PAGES.find(candidate => candidate === first);
	if (!page) return undefined;
	// Ids are letters, digits and hyphens. Anybody can write an address, so anything else names nothing.
	return { page, ...(second && /^[0-9A-Za-z-]+$/.test(second) ? { id: second } : {}), query: new URLSearchParams(search) };
}

function subscribe(callback: () => void): () => void {
	window.addEventListener("hashchange", callback);
	return () => window.removeEventListener("hashchange", callback);
}

export function useHash(): string {
	return useSyncExternalStore(subscribe, () => window.location.hash);
}

export function navigate(hash: string): void {
	window.location.hash = hash;
}
