// The little state the whole console shares: what changed, whether the relay answers, who is signed in, and what was
// just done.
import { ApiError, createClient, type Input, type Me, type OperationId, type Output } from "@omp-mesh/api";
import { useSyncExternalStore } from "react";
import type { Visit } from "./github";

export interface Notice {
	id: number;
	text: string;
}

/** The session behind the page stopped being the shown person's while something was typed, which stays on screen. */
export interface Ended {
	why: string;
	/** Who is signed in instead, when somebody is. */
	other?: Me;
}

/**
 * `link`: a one-time link was opened and waits for the button, with `me` when somebody is signed in already. Its token
 * lives only here and in `unreachable`, in memory, until it is sent or the page goes.
 */
export type SessionState =
	| { status: "loading" }
	| { status: "in"; me: Me; ended?: Ended }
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

/** The other tabs of this browser share the session, and are told when it is over. */
export const tabs = new BroadcastChannel("omp-mesh");

export function signedOut(why?: string): void {
	if (state.session.status !== "in") return set({ session: { status: "out", why }, stale: false });
	tabs.postMessage("out");
	// Nothing said to or about whoever was here is left for whoever comes next.
	set({ session: { status: "out", why }, notice: null, visit: undefined, stale: false });
}

/** The relay said who is here. Somebody else than the page shows gets a page of their own. */
export function met(me: Me): void {
	const { session } = state;
	if (session.status !== "in") return signedIn(me);
	// Only a sign-in since answers the question of one; looking at another tab and back does not.
	if (session.me.id === me.id) return set({ session: { status: "in", me }, stale: state.stale && me.signed_in_at === session.me.signed_in_at });
	const why = `${me.name} is signed in here now.`;
	if (typing()) return set({ session: { status: "in", me: session.me, ended: { why, other: me } }, stale: false });
	set({ visit: undefined });
	signedIn(me);
	notify(why);
}

/** Asks who is here, after something may have changed it: another tab, or time this one spent out of sight. */
export function recheck(): void {
	const { session } = state;
	if (session.status !== "in" || session.ended !== undefined) return;
	api("me.get", {}).then(met, () => {});
}

/**
 * After the session was lost under something typed: goes on when the same person is signed in again. Says why not
 * otherwise, unless somebody else is, which the dialog shows.
 */
export async function resume(): Promise<string | undefined> {
	const { session } = state;
	if (session.status !== "in" || !session.ended) return;
	try {
		const me = await api("me.get", {});
		// Somebody else: the dialog then offers to go on as them.
		if (me.id !== session.me.id) met(me);
		else {
			signedIn(me);
			changed();
		}
	} catch (cause) {
		return cause instanceof ApiError && cause.code === "unauthorized" ? "You are not signed in yet." : explain(cause);
	}
}

/**
 * Asks the relay who is here. Opening a one-time link does not use it up, since a browser may open an address in more
 * than one document, as prefetchers and link scanners do: it is sent only by the button. An owner whose sign-in is still
 * fresh needs neither, and the token is dropped.
 */
export function loadSession(token?: string): void {
	api("me.get", {}).then(
		me => (token === undefined || (me.role === "owner" && me.fresh_until > Date.now()) ? signedIn(me) : offerLink(token, me)),
		(cause: unknown) => {
			// Only the relay saying so means nobody is signed in; any other failure says nothing about that.
			if (!(cause instanceof ApiError && cause.code === "unauthorized")) return unreachable(token);
			if (token === undefined) return signedOut();
			offerLink(token);
		},
	);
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

/**
 * Something on screen holds what somebody typed or chose: an open dialog with fields, or what is marked to be kept. A
 * question with nothing but buttons holds nothing.
 */
export function typing(): boolean {
	return document.querySelector("dialog[open] form :is(input, textarea, select), [data-keep]") !== null;
}

/** A session stopped holding: straight to the signed-out page, unless that would lose what is typed. */
function sessionEnded(me: Me): void {
	const why = "Your session has ended.";
	if (!typing()) return signedOut(why);
	tabs.postMessage("out");
	set({ session: { status: "in", me, ended: { why } } });
}

/** Whether an answer says who is signed in; something in front of the relay may answer in its place. */
function isMe(answer: unknown): boolean {
	return typeof answer === "object" && answer !== null && "id" in answer && typeof answer.id === "string" && "role" in answer && typeof answer.role === "string";
}

/** A request that hangs is given up, so that a slow relay is said to be away instead of waited for without end. */
const send = (url: string, init: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });

/** Every request names the person the page shows, so that it is never done as somebody else. */
const asShown = createClient({ fetch: send, person: () => (state.session.status === "in" ? state.session.me.id : undefined) });

/** For the requests that ask or change who is signed in. */
const asAnyone = createClient({ fetch: send });
const ABOUT_THE_SESSION: readonly OperationId[] = ["me.get", "session.open", "session.options", "session.github", "session.visit"];

/** What a proxy in front of the relay answers while the relay is restarting. */
const AWAY = [502, 503, 504];

/** `call`, keeping track of whether the relay answers and whether the session still holds. */
export async function api<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
	try {
		const output = await (ABOUT_THE_SESSION.includes(id) ? asAnyone : asShown)(id, input);
		if ((id === "me.get" || id === "session.open") && !isMe(output)) throw new Error("the answer does not say who is signed in");
		set({ offline: false, readAt: Date.now() });
		return output;
	} catch (error) {
		if (!(error instanceof ApiError) || AWAY.includes(error.status)) {
			set({ offline: true });
			throw error;
		}
		if (state.offline) set({ offline: false });
		if (error.code === "unauthorized" && state.session.status === "in" && !state.session.ended) sessionEnded(state.session.me);
		if (error.code === "other_person") recheck();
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
