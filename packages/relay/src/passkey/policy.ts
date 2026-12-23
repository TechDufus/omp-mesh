/**
 * Who needs a passkey, what a session may do with and without one, and the challenges the relay has out. Owners and
 * admins need one on every relay but one that only its own machine can reach: there is no setting that says otherwise.
 */
import type { Role } from "@omp-mesh/api";
import { MINUTE, newSecret } from "@omp-mesh/protocol";
import type { SessionRow } from "../api/session";

/** The name and the one address passkeys are made for and used at (WebAuthn's relying party). */
export interface RelyingParty {
	id: string;
	origin: string;
}

export const CEREMONY_MS = 5 * MINUTE;
/** Ceremonies under way at once; one session has one of each kind. */
const MAX_CHALLENGES = 4096;

/**
 * The address browsers can use passkeys at: the public one when it is https and has a name (an RP id is never an
 * address in numbers), or `localhost` on a relay nobody else reaches. Otherwise there is none.
 */
export function relyingParty(plain: boolean, publicUrl: string | undefined, port: number): RelyingParty | undefined {
	const url = publicUrl === undefined ? undefined : new URL(publicUrl);
	if (url?.protocol === "https:") return /^\d+(\.\d+){3}$|^\[/.test(url.hostname) ? undefined : { id: url.hostname, origin: url.origin };
	if (!plain) return undefined;
	return { id: "localhost", origin: url?.hostname === "localhost" ? url.origin : `http://localhost:${port}` };
}

/** When this session last proved who holds it: by the command line's link, or with a passkey. */
export const confirmedAt = (session: SessionRow): number | undefined => session.passkey_at ?? (session.via === "link" ? session.created_at : undefined);

export class Passkeys {
	/** By session and purpose: the one challenge out, which works once. */
	#challenges = new Map<string, { challenge: string; expires: number }>();

	constructor(
		/** Owners and admins need one here. */
		readonly required: boolean,
		/** Absent when the relay has no address passkeys work at. */
		readonly rp: RelyingParty | undefined,
	) {}

	needed(role: Role): boolean {
		return this.required && role !== "member";
	}

	/** What the session may do: without a passkey, an owner or admin is a member for as long. */
	rights(session: SessionRow, role: Role): Role {
		return this.needed(role) && confirmedAt(session) === undefined ? "member" : role;
	}

	/**
	 * From when "within 15 minutes" counts: for whoever needs a passkey, the last proof by one or the link, and nothing
	 * without it; else also the sign-in.
	 */
	freshFrom(session: SessionRow, role: Role): number {
		return this.needed(role) ? (confirmedAt(session) ?? 0) : Math.max(session.created_at, session.passkey_at ?? 0);
	}

	/** A new challenge for this session, in place of any it had for the same purpose. */
	challenge(session: SessionRow, purpose: "register" | "confirm", now: number): string {
		const key = `${purpose} ${session.hash}`;
		this.#challenges.delete(key);
		if (this.#challenges.size >= MAX_CHALLENGES) this.#challenges.delete(this.#challenges.keys().next().value ?? "");
		const challenge = newSecret();
		this.#challenges.set(key, { challenge, expires: now + CEREMONY_MS });
		return challenge;
	}

	/** The challenge this session was given, if it is still good; it is used up by being asked for. */
	take(session: SessionRow, purpose: "register" | "confirm", now: number): string | undefined {
		const key = `${purpose} ${session.hash}`;
		const found = this.#challenges.get(key);
		this.#challenges.delete(key);
		return found && found.expires > now ? found.challenge : undefined;
	}
}
