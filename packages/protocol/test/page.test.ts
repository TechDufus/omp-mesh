/** `docs/protocol.md` is what a client is written from, so its tables are held to the checks in `frames.ts`. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOSE, WIRE } from "../src";

const page = readFileSync(join(import.meta.dir, "../../../docs/protocol.md"), "utf8");

/** The words in backticks of the second column, by the first cell of each row of the table under `heading`. */
function table(heading: string): Record<string, string[]> {
	const section = page.split(new RegExp(`^##+ ${heading}$`, "m"))[1]?.split(/^##/m)[0];
	if (section === undefined) throw new Error(`the page has no heading ${heading}`);
	const rows = [...section.matchAll(/^\| `([^`]+)` \| ([^|]*)\|/gm)];
	return Object.fromEntries(rows.map(([, name, cell]) => [name, [...cell.matchAll(/`([^`]+)`/g)].map(word => word[1])]));
}

/** The field names a shape takes, those that may be left out marked `?`. */
function fields(shape: Record<string, (value: unknown) => unknown>): string[] {
	return Object.entries(shape).map(([name, check]) => {
		try {
			check(undefined);
			return `${name}?`;
		} catch {
			return name;
		}
	});
}

const shapes = (of: Record<string, { shape: Record<string, (value: unknown) => unknown> }>): Record<string, string[]> =>
	Object.fromEntries(Object.entries(of).map(([name, check]) => [name, fields(check.shape)]));

describe("the protocol page", () => {
	test("lists every frame with every field, and no other", () => {
		expect(table("Client to relay")).toEqual(shapes(WIRE.clientFrames));
		expect(table("Relay to client")).toEqual(shapes(WIRE.relayFrames));
		expect(table("Inside them")).toEqual(shapes(WIRE.shapes));
	});

	test("lists every value of every fixed list, and no other", () => {
		expect(table("Values")).toEqual(Object.fromEntries(Object.entries(WIRE.values).map(([name, check]) => [name, [...check.values]])));
	});

	test("lists every error and close code, and no other", () => {
		expect(Object.keys(table("Errors")).sort()).toEqual([...WIRE.errorCodes].sort());
		const closes = Object.values(CLOSE).map(String).sort();
		expect(Object.keys(table("Closing")).sort()).toEqual(closes);
		// Nor does the text around the tables name one that does not exist.
		for (const [, code] of page.matchAll(/close[sd]?(?: with)? (\d{4})/gi)) expect(closes).toContain(code);
		for (const [, code] of page.matchAll(/`error` `([a-z_]+)`/g)) expect(WIRE.errorCodes as readonly string[]).toContain(code);
	});
});
