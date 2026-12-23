// The little state the whole console shares: what changed, whether the relay answers, who is signed in, and what was
// just done.
import { ApiError, call, type Input, type Me, type OperationId, type Output } from "@omp-mesh/api";
import { useSyncExternalStore } from "react";

export interface Notice {
	id: number;
	text: string;
}

export type SessionState = { status: "loading" } | { status: "in"; me: Me } | { status: "out"; why?: string } | { status: "unreachable" };

interface State {
	/** Raised by every change made here, so that whatever is shown is read again. */
	revision: number;
	offline: boolean;
	session: SessionState;
	notice: Notice | null;
}

let state: State = { revision: 0, offline: false, session: { status: "loading" }, notice: null };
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

export function signedIn(me: Me): void {
	set({ session: { status: "in", me } });
}

export function signedOut(why?: string): void {
	set({ session: { status: "out", why } });
}

export function unreachable(): void {
	set({ session: { status: "unreachable" } });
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

/** `call`, keeping track of whether the relay answers and whether the session still holds. */
export async function api<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
	try {
		const output = await call(id, input);
		if (state.offline) set({ offline: false });
		return output;
	} catch (error) {
		if (!(error instanceof ApiError)) {
			set({ offline: true });
			throw error;
		}
		if (state.offline) set({ offline: false });
		if (error.code === "unauthorized" && state.session.status === "in") signedOut("Your session has ended.");
		throw error;
	}
}

/** What to tell a person about a failed call: what happened and what to do. */
export function explain(error: unknown): string {
	if (!(error instanceof ApiError)) return "The relay could not be reached. Check that it is running, then try again.";
	switch (error.code) {
		case "fresh_sign_in":
			return "This gives more access than before, so it needs a sign-in from the last 15 minutes. Run omp-mesh-relay console on the relay's machine, open the new link and do it again.";
		case "version_mismatch":
			return "Somebody else changed this a moment ago. Close this, check what it says now, and try again.";
		default:
			return error.message;
	}
}
