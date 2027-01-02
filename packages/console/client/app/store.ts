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
	/** The same person is signed in, and the passkey is all that is missing. */
	passkey?: boolean;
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

/** An error whose message is already what to tell the person. */
export class Explained extends Error {}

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
	/** The sign-in for which the person chose to go on without their passkey. */
	without: string | undefined;
}

const WITHOUT_KEY = "omp-mesh-without-passkey";
const thisSignIn = (me: Me) => `${me.id}:${me.signed_in_at}`;

function readLocal(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}
function writeLocal(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {}
}
function readSession(key: string): string | null {
	try {
		return sessionStorage.getItem(key);
	} catch {
		return null;
	}
}
function writeSession(key: string, value: string | null): void {
	try {
		if (value === null) sessionStorage.removeItem(key);
		else sessionStorage.setItem(key, value);
	} catch {}
}

/** Separate external stores for high-frequency live signals so background polls never re-render the whole tree. */
let lastReadAt: number | undefined;
const readAtListeners = new Set<() => void>();
function markReadAt(): void {
	lastReadAt = Date.now();
	for (const fn of readAtListeners) fn();
}
export function useReadAt(): number | undefined {
	return useSyncExternalStore(
		fn => {
			readAtListeners.add(fn);
			return () => readAtListeners.delete(fn);
		},
		() => lastReadAt,
	);
}

let liveRev = 0;
let liveConnected = false;
const liveListeners = new Set<() => void>();
function emitLive(): void {
	for (const fn of liveListeners) fn();
}
export function useLiveRevision(): number {
	return useSyncExternalStore(
		fn => {
			liveListeners.add(fn);
			return () => liveListeners.delete(fn);
		},
		() => liveRev,
	);
}
export function useLiveStream(): boolean {
	return useSyncExternalStore(
		fn => {
			liveListeners.add(fn);
			return () => liveListeners.delete(fn);
		},
		() => liveConnected,
	);
}

const cacheClearers = new Set<() => void>();
export function onClearCache(fn: () => void): () => void {
	cacheClearers.add(fn);
	return () => cacheClearers.delete(fn);
}
function clearCaches(): void {
	for (const fn of cacheClearers) fn();
}

let eventSource: EventSource | undefined;
let livePushTimer: ReturnType<typeof setTimeout> | undefined;

function stopLiveStream(): void {
	if (livePushTimer) {
		clearTimeout(livePushTimer);
		livePushTimer = undefined;
	}
	if (eventSource) {
		eventSource.close();
		eventSource = undefined;
	}
	if (liveConnected) {
		liveConnected = false;
		emitLive();
	}
}
function syncLiveStream(): void {
	if (typeof EventSource === "undefined" || typeof document === "undefined") return;
	const active = state.session.status === "in" && !state.session.ended && !document.hidden;
	if (!active) return stopLiveStream();
	if (eventSource) return;
	try {
		const es = new EventSource("/events");
		eventSource = es;
		es.onopen = () => {
			if (eventSource !== es) return;
			if (!liveConnected) {
				liveConnected = true;
				emitLive();
			}
		};
		es.onmessage = () => {
			if (eventSource !== es) return;
			if (!livePushTimer) {
				livePushTimer = setTimeout(() => {
					livePushTimer = undefined;
					if (state.session.status !== "in" || state.session.ended) return;
					liveRev++;
					markReadAt();
					emitLive();
				}, 250);
			}
		};
		es.onerror = () => {
			if (eventSource !== es) return;
			if (liveConnected) {
				liveConnected = false;
				emitLive();
			}
			if (es.readyState === EventSource.CLOSED) {
				eventSource = undefined;
			}
		};
	} catch {}
}
if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) stopLiveStream();
		else syncLiveStream();
	});
}
if (typeof window !== "undefined") {
	window.addEventListener("pagehide", stopLiveStream);
	window.addEventListener("beforeunload", stopLiveStream);
}

const kept = Number(readLocal(DAYS_KEY));
let state: State = { revision: 0, offline: false, readAt: undefined, days: PERIODS.find(days => days === kept) ?? 30, session: { status: "loading" }, notice: null, visit: undefined, stale: false, without: readSession(WITHOUT_KEY) ?? undefined };
const listeners = new Set<() => void>();

function set(patch: Partial<State>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
	if ("session" in patch) syncLiveStream();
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
	writeLocal(DAYS_KEY, String(days));
	set({ days });
	const hash = window.location.hash;
	if (/[?&]days=\d+/.test(hash)) window.location.hash = hash.replace(/days=\d+/, `days=${days}`);
}

/**
 * Whether the same person's new session would take the page from under something typed, by asking for the passkey.
 * Then the page stays, and the passkey is asked for on top of it.
 */
function held(me: Me): boolean {
	const { session, without } = state;
	if (session.status !== "in" || session.me.id !== me.id || !asksForPasskey(me, without) || asksForPasskey(session.me, without) || !typing()) return false;
	set({ session: { status: "in", me: session.me, ended: { why: "Confirm with your passkey to go on.", passkey: true } }, stale: false });
	return true;
}

export function signedIn(me: Me): void {
	if (!held(me)) set({ session: { status: "in", me }, stale: false });
}

export function cameBack(visit: Visit | undefined): void {
	set({ visit });
}

export function freshEnough(): void {
	set({ stale: false });
}

/** Whether to ask for the passkey before anything else is shown. */
export function asksForPasskey(me: Me, without: string | undefined): boolean {
	return me.passkeys.required && !me.passkeys.confirmed && without !== thisSignIn(me);
}

/** Goes on with a member's rights, or, with `false`, asks for the passkey again. */
export function goWithout(me: Me, go: boolean): void {
	const without = go ? thisSignIn(me) : undefined;
	writeSession(WITHOUT_KEY, without ?? null);
	set({ without });
}

/** The other tabs of this browser share the session, and are told when it is over. */
export const tabs = new BroadcastChannel("omp-mesh");

export function signedOut(why?: string): void {
	clearCaches();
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
	if (session.me.id === me.id) return held(me) ? undefined : set({ session: { status: "in", me }, stale: state.stale && me.signed_in_at === session.me.signed_in_at });
	const why = `${me.name} is signed in here now.`;
	if (typing()) return set({ session: { status: "in", me: session.me, ended: { why, other: me } }, stale: false });
	clearCaches();
	set({ visit: undefined });
	signedIn(me);
	notify(why);
}

/** Ends this session. */
export function signOut(): void {
	stopLiveStream();
	api("session.close", {}).then(
		() => {
			// What an earlier visit to GitHub said belongs to whoever was here.
			cameBack(undefined);
			signedOut("You signed out.");
		},
		(cause: unknown) => notify(explain(cause)),
	);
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
		me => (token === undefined || (me.rights === "owner" && me.fresh_until > Date.now()) ? signedIn(me) : offerLink(token, me)),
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

/** Something changed on the relay: clear cached reads and read again. */
export function changed(): void {
	clearCaches();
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
	return typeof answer === "object" && answer !== null && "id" in answer && typeof answer.id === "string" && "rights" in answer && typeof answer.rights === "string" && "passkeys" in answer;
}

/** A request that hangs is given up, so that a slow relay is said to be away instead of waited for without end. */
const send = (url: string, init: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });

/** Every request names the person the page shows, so that it is never done as somebody else. */
const asShown = createClient({ fetch: send, person: () => (state.session.status === "in" ? state.session.me.id : undefined) });

/** For the requests that ask or change who is signed in. */
const asAnyone = createClient({ fetch: send });
const ABOUT_THE_SESSION: readonly OperationId[] = ["me.get", "session.open", "session.options", "session.github", "session.visit"];
const ANSWERS_ME: readonly OperationId[] = ["me.get", "session.open", "session.passkey", "me.registerPasskey"];
/** Requests answered with a new session cookie, which ends the old one. */
const REPLACES_SESSION: readonly OperationId[] = ["session.open", "session.passkey", "me.registerPasskey"];
let replacing: Promise<unknown> = Promise.resolve();
let doubting = false;

/**
 * A request refused as signed out may have been sent under a cookie that was replaced while it was on its way, by a
 * passkey or another tab. Only asking afterwards says whether the session is over.
 */
function doubt(): void {
	if (doubting) return;
	doubting = true;
	const ask = (): Promise<void> => {
		const since = replacing;
		return since
			.then(() => asAnyone("me.get", {}))
			.then(
				me => {
					if (isMe(me)) met(me);
				},
				(cause: unknown) => {
					// The cookie was replaced while this question was on its way too.
					if (replacing !== since) return ask();
					const { session } = state;
					if (cause instanceof ApiError && cause.code === "unauthorized" && session.status === "in" && !session.ended) sessionEnded(session.me);
				},
			);
	};
	ask().finally(() => {
		doubting = false;
	});
}

/** What a proxy in front of the relay answers while the relay is restarting. */
const AWAY = [502, 503, 504];

/** `call`, keeping track of whether the relay answers and whether the session still holds. */
export async function api<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
	try {
		const request = (ABOUT_THE_SESSION.includes(id) ? asAnyone : asShown)(id, input);
		if (REPLACES_SESSION.includes(id)) replacing = request.catch(() => {});
		const output = await request;
		if (ANSWERS_ME.includes(id) && !isMe(output)) throw new Error("the answer does not say who is signed in");
		if (state.offline) set({ offline: false });
		markReadAt();
		return output;
	} catch (error) {
		if (!(error instanceof ApiError) || AWAY.includes(error.status)) {
			set({ offline: true });
			throw error;
		}
		if (state.offline) set({ offline: false });
		if (error.code === "unauthorized" && state.session.status === "in" && !state.session.ended) doubt();
		if (error.code === "other_person") recheck();
		if (error.code === "fresh_sign_in" || error.code === "passkey_required") set({ stale: true });
		throw error;
	}
}

/** What to tell a person about a failed call: what happened and what to do. */
export function explain(error: unknown): string {
	if (error instanceof Explained) return error.message;
	if (!(error instanceof ApiError) || AWAY.includes(error.status)) return "The relay could not be reached. Check that it is running, then try again.";
	switch (error.code) {
		case "passkey_required":
			return "This needs your passkey. Confirm with it, then do it again.";
		case "fresh_sign_in":
			return state.session.status === "in" && state.session.me.passkeys.required
				? "This gives more access than before, so it needs your passkey to have confirmed you in the last 15 minutes. Confirm, then do it again."
				: "This gives more access than before, so it needs a sign-in from the last 15 minutes. Sign in again, then do it again.";
		case "version_mismatch":
			return "Somebody else changed this a moment ago. Close this, check what it says now, and try again.";
		default:
			return error.message;
	}
}
