import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { registerCommands } from "../../packages/plugin/src/commands";
import type { Mesh } from "../../packages/plugin/src/mesh";
import * as wording from "../../packages/plugin/src/wording";
import { calls, type LineKind, mates, pieces, quotes, type Said, scenes, team } from "../pages/landing/talk";

const PLUGINS_OWN: Partial<Record<LineKind, true>> = { result: true, message: true, notice: true };
const steps = scenes.flatMap(scene => scene.steps);
const lines = [...steps.flatMap(step => step.lines), ...team.flatMap(desk => desk.lines)];

/** What the plugin says, asked here and not taken from the page's data. */
function spoken({ say, args }: Said): string {
	const part = wording[say] as string | ((...given: unknown[]) => string);
	return typeof part === "string" ? part : part(...args);
}

/** Everything shown in the plugin's name, with the whole text each is taken from. */
const quoted = [
	...lines.filter(line => PLUGINS_OWN[line.kind]).map(line => [line, line.text] as const),
	...calls.map(entry => [entry, entry.answer] as const),
].map(([entry, shown]) => ({ shown, quote: quotes.get(entry), full: (quotes.get(entry)?.of ?? []).map(spoken).join("\n") }));

/** Whether `part` stands in `text` as a whole line, or as whole sentences of one. */
function isWhole(part: string, text: string): boolean {
	for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) {
		const before = text.slice(0, at);
		const after = text.slice(at + part.length);
		const starts = before === "" || before.endsWith("\n") || /[.?!] $/.test(before);
		const ends = after === "" || after.startsWith("\n") || (/[.?!]$/.test(part) && after.startsWith(" "));
		if (starts && ends) return true;
	}
	return false;
}

describe("what the page says in the plugin's name", () => {
	test("every result, message, notice and answer is the plugin's text with only whole parts left out", () => {
		expect(quoted.length).toBeGreaterThan(calls.length);
		for (const { shown, quote, full } of quoted) {
			expect(quote, shown).toBeDefined();
			const all = pieces(full);
			const keep = quote?.keep ?? [];
			expect(keep, shown).not.toBeEmpty();
			let rest = shown;
			let last = { n: -1, line: -1 };
			for (const n of keep) {
				const piece = all[n];
				if (!piece || n <= last.n) throw new Error(`piece ${n} is out of order or not there: ${shown}`);
				expect(isWhole(piece.text, full), `not a whole sentence or line: ${piece.text}`).toBe(true);
				const shownAs = `${last.n < 0 ? "" : last.line === piece.line ? " " : "\n"}${piece.text}`;
				expect(rest.startsWith(shownAs), shown).toBe(true);
				rest = rest.slice(shownAs.length);
				last = { n, line: piece.line };
			}
			expect(rest, shown).toBe("");
		}
	});

	test("the people of a project are listed as `/mesh` lists them", async () => {
		let run: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
		const pi = { registerCommand: (_name: string, { handler }: { handler: typeof run }) => (run = handler) } as unknown as ExtensionAPI;
		const mesh = {
			root: "/none",
			ready: Promise.resolve(),
			store: { label: "mesh.example.org", dir: "/none", settings: { member: "alice", deviceName: "laptop" } },
			record: {},
			linkState: "up",
			address: "alice@laptop.1",
			vouched: true,
			peerMailEnabled: () => true,
			unverifiedMembers: () => [],
			waiting: 0,
			pending: () => [],
			waitingAtRelay: () => [],
			work: () => [],
			numbers: () => undefined,
			landed: () => [],
			roster: () => ({ self: "alice@laptop.1", member: "alice", joined: [mates], peerMail: ["bob@web-app"] }),
		} as unknown as Mesh;
		registerCommands(pi, mesh);
		let said = "";
		await run?.("", { hasUI: true, ui: { notify: (text: string) => (said = text) } } as unknown as ExtensionCommandContext);
		const listing = lines.filter(line => line.kind === "listing").map(line => line.text);
		expect(listing).toHaveLength(1);
		expect(said).toEndWith(`\n\n${listing[0]}`);
	});

	test("what people and agents say never passes for the plugin's", () => {
		for (const line of lines.filter(line => !PLUGINS_OWN[line.kind])) {
			expect(quotes.has(line), line.text).toBe(false);
			expect(line.text).not.toContain("omp-mesh");
		}
	});
});

test("the scenes fit the demonstration", () => {
	expect(scenes.map(scene => scene.id)).toEqual(["ask", "claim", "away"]);
	expect(calls.map(entry => entry.id)).toEqual(["see", "ask", "claim", "wait"]);
	for (const scene of scenes) {
		expect(scene.steps.length).toBeWithin(5, 8);
	}
	// Two people, each at a world of their own.
	expect(new Set(team.map(desk => desk.at)).size).toBe(team.length);
	for (const { who, address } of team) expect(address).toStartWith(`${who}@`);
	for (const step of steps) {
		expect(step.caption.length, step.caption).toBeLessThanOrEqual(90);
		expect(step.lines.length, step.caption).toBeWithin(1, 5);
		expect(step.to, step.caption).not.toBe(step.at);
		for (const line of step.lines) expect(line.text).not.toContain("\n");
	}
});

test("no text names anybody or anything but the examples", () => {
	const texts = [
		...scenes.flatMap(scene => [scene.title, ...scene.steps.flatMap(step => [step.caption, ...step.lines.map(line => line.text)])]),
		...calls.flatMap(entry => [entry.call, entry.answer]),
		...team.flatMap(({ address, lines }) => [address, ...lines.map(line => line.text)]),
		// Also what is left out of them: the data of the page holds it.
		...quoted.map(({ full }) => full),
	];
	const all = texts.join("\n");
	const addresses = all.match(/[\w.-]*[\w-]@[\w.-]*[\w-]/g) ?? [];
	expect(addresses).not.toBeEmpty();
	for (const address of addresses) expect(address).toMatch(/^(?:alice|bob|carol)@(?:(?:laptop|desk|server)\.[1-9]|web-app|api)$/);
	for (const [, machine] of all.matchAll(/machine `([^`]*)`/g)) expect(machine).toMatch(/^(?:laptop|desk|server)$/);
	// Whatever looks like a repository or a path is one of the example's.
	for (const [path] of all.matchAll(/(?<![\w:/.-])[A-Za-z][\w.-]*(?:\/[\w.-]+)+/g)) expect(path).toMatch(/^(?:acme\/(?:web-app|api)\b|src\/|fix\/|origin\/)/);
	for (const [host] of all.matchAll(/\b[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|sh|local|lan|internal)\b/g)) expect(host).toBe("mesh.example.org");
	expect(all).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b|https?:\/\/|\/home\/|~\//);
});
