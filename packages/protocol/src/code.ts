import { isUuid } from "./names";

/** What a person pastes to join: where the relay is, the key it must prove, and a secret that works once. */
export interface EnrollCode {
	id: string;
	secret: string;
	relayKey: string;
	/** `wss://host[:port]`, or `ws://` on loopback. */
	url: string;
	/** Only in a code made by a device: its key, and the secret the relay never sees (`vouchMac`). */
	vouch?: { by: string; secret: string };
}

const VERSION = "ompm1";
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** `ompm1:<id>:<secret>:<relay key>[:<device key>:<vouch secret>]@<url>`. */
export function formatCode(code: EnrollCode): string {
	const vouch = code.vouch ? `:${code.vouch.by}:${code.vouch.secret}` : "";
	return `${VERSION}:${code.id}:${code.secret}:${code.relayKey}${vouch}@${code.url}`;
}

export function parseCode(text: string): EnrollCode | undefined {
	const trimmed = text.trim().replace(/^(["'`])(.*)\1$/, "$2");
	const at = trimmed.indexOf("@");
	const [version, id, secret, relayKey, ...rest] = trimmed.slice(0, Math.max(at, 0)).split(":");
	const url = relayUrl(trimmed.slice(at + 1));
	if (version !== VERSION || !url || !isUuid(id ?? "") || ![secret, relayKey, ...rest].every(part => part !== undefined && KEY.test(part))) return undefined;
	if (rest.length !== 0 && rest.length !== 2) return undefined;
	return { id, secret, relayKey, url, ...(rest.length === 2 ? { vouch: { by: rest[0], secret: rest[1] } } : {}) };
}

/** The origin of a relay address; plain `ws://` only where nobody else can listen. */
export function relayUrl(text: string): string | undefined {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return undefined;
	}
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
	if (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback)) return undefined;
	if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return undefined;
	return `${url.protocol}//${url.host}`;
}
