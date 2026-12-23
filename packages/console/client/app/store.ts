// The little state the whole console shares: what changed, whether the relay answers, who is signed in, and what was
// just done.
import { ApiError, createClient, type Input, type Me, type OperationId, type Output } from "@omp-mesh/api";
import { useSyncExternalStore } from "react";
import type { Visit } from "./github";

export interface Notice {
	id: number;
	text: string;
}

/**
 * `link`: a one-time link was opened and waits for the button, with `me` when somebody is signed in already. Its token
 * lives only here and in `unreachable`, in memory, until it is sent or the page goes.
 */
export type SessionState =
	| { status: "loading" }
	/** `ended`: the session stopped holding while something was typed, which stays on screen until they sign in again. */
	| { status: "in"; me: Me; ended?: string }
	| { status: "out"; why?: string }
	| { status: "link"; token: string; me?: Me }
	| { status: "unreachable"; token?: string };

/** How many days the numbers cover. */
export type Days = 7 | 30 | 90;
export const PERIODS: readonly Days[] = [7, 30, 90];

const DAYS_KEY = "omp-mesh-days";

interface State {
	/** Raised by every change made here, so that whatever is shown is read again. */
	revision: number;
	offline: boolean;
	/** When the relay last answered, by the browser's clock. */
	readAt: number | undefined;
	/** The period of every number on every page. */
	days: Days;
	session: SessionState;
	notice: Notice | null;
	/** The visit to GitHub the browser came back from, when it did not do what was asked. */
	visit: Visit | undefined;
	/** A change was refused for want of a sign-in from the last 15 minutes. */
	stale: boolean;
}

const kept = Number(localStorage.getItem(DAYS_KEY));
let state: State = { revision: 0, offline: false, readAt: undefined, days: PERIODS.find(days => days === kept) ?? 30, session: { status: "loading" }, notice: null, visit: undefined, stale: false };
const listeners = new Set<() => void>();

function set(patch: Partial<State>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useStore<K extends keyof State>(key: K): State[K] {
	return useSyncExternalStore(subscribe, () => state[key]);
}

/** Chooses the period; an address that names one is changed with it, so that it stays true. */
export function choosePeriod(days: Days): void {
	localStorage.setItem(DAYS_KEY, String(days));
	set({ days });
	const hash = window.location.hash;
	if (/[?&]days=\d+/.test(hash)) window.location.hash = hash.replace(/days=\d+/, `days=${days}`);
}

export function signedIn(me: Me): void {
	set({ session: { status: "in", me }, stale: false });
}

export function cameBack(visit: Visit | undefined): void {
	set({ visit });
}

export function freshEnough(): void {
	set({ stale: false });
}

export function signedOut(why?: string): void {
	set({ session: { status: "out", why } });
}

export function unreachable(token?: string): void {
	set({ session: { status: "unreachable", token } });
}

export function offerLink(token: string, me?: Me): void {
	set({ session: { status: "link", token, me } });
}

export function notify(text: string): void {
	set({ notice: { id: (state.notice?.id ?? 0) + 1, text } });
}

export function dismissNotice(): void {
	set({ notice: null });
}

/** Something changed on the relay: read again. */
export function changed(): void {
	set({ revision: state.revision + 1 });
}

/** Something on screen holds what somebody typed: an open dialog's form, or what is marked to be kept. */
export function typing(): boolean {
	return document.querySelector("dialog[open] form, [data-keep]") !== null;
}

/** A session stopped holding: straight to the signed-out page, unless that would lose what is typed. */
function sessionEnded(me: Me): void {
	const why = "Your session has ended.";
	if (typing()) set({ session: { status: "in", me, ended: why } });
	else signedOut(why);
}

/** A request that hangs is given up, so that a slow relay is said to be away instead of waited for without end. */
const call = createClient({ fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }) });

/** What a proxy in front of the relay answers while the relay is restarting. */
const AWAY = [502, 503, 504];

/** `call`, keeping track of whether the relay answers and whether the session still holds. */
export async function api<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
	try {
		const output = await call(id, input);
		set({ offline: false, readAt: Date.now() });
		return output;
	} catch (error) {
		if (!(error instanceof ApiError) || AWAY.includes(error.status)) {
			set({ offline: true });
			throw error;
		}
		if (state.offline) set({ offline: false });
		if (error.code === "unauthorized" && state.session.status === "in" && !state.session.ended) sessionEnded(state.session.me);
		if (error.code === "fresh_sign_in") set({ stale: true });
		throw error;
	}
}

/** What to tell a person about a failed call: what happened and what to do. */
export function explain(error: unknown): string {
	if (!(error instanceof ApiError) || AWAY.includes(error.status)) return "The relay could not be reached. Check that it is running, then try again.";
	switch (error.code) {
		case "fresh_sign_in":
			return "This gives more access than before, so it needs a sign-in from the last 15 minutes. Sign in again, then do it again.";
		case "version_mismatch":
			return "Somebody else changed this a moment ago. Close this, check what it says now, and try again.";
		default:
			return error.message;
	}
}
