/**
 * The part of CBOR (RFC 8949) WebAuthn uses, read strictly as CTAP2's canonical form is written: definite lengths in
 * their shortest form, no tags or floats, no key twice. Anything else is refused.
 */

export type Cbor = number | string | boolean | null | Uint8Array<ArrayBuffer> | Cbor[] | Map<number | string, Cbor>;

/** Deeper than any attestation object or credential key. */
const MAX_DEPTH = 4;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class CborError extends Error {}

/** One item from `start`, and where the next begins. */
export function readCbor(bytes: Uint8Array<ArrayBuffer>, start = 0): { value: Cbor; end: number } {
	let at = start;
	const take = (length: number): Uint8Array<ArrayBuffer> => {
		if (length > bytes.length - at) throw new CborError("it ends in the middle of an item");
		at += length;
		return bytes.subarray(at - length, at);
	};

	const argument = (info: number): number => {
		if (info < 24) return info;
		if (info > 26) throw new CborError("indefinite or oversized length");
		const size = 1 << (info - 24);
		let value = 0;
		for (const byte of take(size)) value = value * 256 + byte;
		if (value < (size === 1 ? 24 : 256 ** (size / 2))) throw new CborError("a length not in its shortest form");
		return value;
	};

	const item = (depth: number): Cbor => {
		const [head] = take(1);
		const major = head >> 5;
		const info = head & 31;
		if (major === 7) {
			if (info === 20) return false;
			if (info === 21) return true;
			if (info === 22) return null;
			throw new CborError("an unsupported simple value or float");
		}
		if (major === 6) throw new CborError("a tag");
		const length = argument(info);
		if (major === 0) return length;
		if (major === 1) return -1 - length;
		if (major === 2) return take(length);
		if (major === 3) return utf8.decode(take(length));
		if (depth >= MAX_DEPTH) throw new CborError("nested too deeply");
		if (major === 4) {
			const list: Cbor[] = [];
			for (let i = 0; i < length; i++) list.push(item(depth + 1));
			return list;
		}
		const map = new Map<number | string, Cbor>();
		for (let i = 0; i < length; i++) {
			const key = item(depth + 1);
			if (typeof key !== "number" && typeof key !== "string") throw new CborError("a key that is neither a number nor text");
			if (map.has(key)) throw new CborError("a key twice");
			map.set(key, item(depth + 1));
		}
		return map;
	};

	return { value: item(0), end: at };
}
