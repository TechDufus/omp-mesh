/**
 * The conversations of the landing page's demonstration. Read at build time only: it runs the plugin's own functions, so
 * what the page shows as said by omp-mesh is what the product says. Never import it from the browser bundle.
 */
import type { WorkItem } from "../../../packages/protocol/src";
import * as wording from "../../../packages/plugin/src/wording";
import type { Meeting } from "../../../packages/plugin/src/work";

export type Machine = "laptop" | "desk" | "server";
/** `notice`: what the plugin tells a person by itself. `listing`: what a command of theirs prints. */
export type LineKind = "person" | "agent" | "call" | "result" | "message" | "notice" | "listing";
export interface Line {
	kind: LineKind;
	text: string;
}
export interface Step {
	at: Machine;
	/** What the visitor should understand, at most 90 characters, plain words. */
	caption: string;
	lines: Line[];
	/** Something travels to that machine when this step is over. */
	to?: Machine;
}
export interface Scene {
	id: string;
	title: string;
	steps: Step[];
}
export interface Call {
	id: "see" | "ask" | "claim" | "wait";
	call: string;
	answer: string;
}

type Wording = typeof wording;
/** A function or fixed sentence of the plugin, with the example data it is given. */
export type Said = {
	[K in keyof Wording]: Wording[K] extends (...args: infer A) => string ? { say: K; args: A } : Wording[K] extends string ? { say: K; args: [] } : never;
}[keyof Wording];

/** Where a shown text comes from: what the plugin says, one text a line, and which {@link pieces} of that are shown. */
export interface Quote {
	of: readonly Said[];
	keep: readonly number[];
}

/**
 * A text in the parts that may be left out: whole lines, and in running text whole sentences. A quoted or listed line stays
 * whole.
 */
export function pieces(full: string): { text: string; line: number }[] {
	return full.split("\n").flatMap((whole, line) => {
		if (whole === "") return [];
		const parts = /^[\s>#-]/.test(whole) ? [whole] : whole.split(/(?<=[.?!]) (?=[A-Z`[])/);
		return parts.map(text => ({ text, line }));
	});
}

function spoken({ say, args }: Said): string {
	const part = wording[say] as string | ((...given: unknown[]) => string);
	return typeof part === "string" ? part : part(...args);
}

const sources = new Map<Line | Call, Quote>();
/** How each `result`, `message` and `answer` was shortened. */
export const quotes: ReadonlyMap<Line | Call, Quote> = sources;

/** `keep`: the pieces to show; none of them named shows all. */
function shorten(of: Said | readonly Said[], keep: readonly number[]): { text: string; quote: Quote } {
	const list = "say" in of ? [of] : of;
	const all = pieces(list.map(spoken).join("\n"));
	const kept = keep.length > 0 ? keep : [...all.keys()];
	let text = "";
	let line: number | undefined;
	for (const n of kept) {
		const piece = all[n];
		if (!piece) throw new Error(`${list.map(({ say }) => say).join(", ")} has no piece ${n}`);
		text += `${line === undefined ? "" : line === piece.line ? " " : "\n"}${piece.text}`;
		line = piece.line;
	}
	return { text, quote: { of: list, keep: kept } };
}

function quoted(kind: "result" | "message" | "notice", of: Said | readonly Said[], ...keep: number[]): Line {
	const { text, quote } = shorten(of, keep);
	const line: Line = { kind, text };
	sources.set(line, quote);
	return line;
}

function answered(id: Call["id"], call: string, of: Said, ...keep: number[]): Call {
	const { text, quote } = shorten(of, keep);
	const entry: Call = { id, call, answer: text };
	sources.set(entry, quote);
	return entry;
}

const person = (text: string): Line => ({ kind: "person", text });
const agent = (text: string): Line => ({ kind: "agent", text });
const call = (text: string): Line => ({ kind: "call", text });
const writeCall = (to: string, body: string): string => `write agent://${to} "${body}"`;
const claimCall = (op: "claim" | "release", issue: number): string => `mesh {"op": "${op}", "issue": ${issue}}`;

const MINUTES = 60;
const HOURS = 60 * MINUTES;
const repo = "acme/web-app";
const project = "web-app";
const member = "alice";
const laptop = "alice@laptop.1";
const desk = "alice@desk.1";
const everyAgent = `${member}@${project}`;
const file = "src/cart/total.ts";

/** What the desk's conversation changed, as another one reads it while the desk sits idle. */
const deskChange: WorkItem = { repo, claimed: false, since_s: 14 * MINUTES, paths: [file] };
const DESK_IDLE = 12 * MINUTES;
const claimed = (issue: number, ago_s: number): WorkItem => ({ repo, claimed: true, since_s: ago_s, issue, paths: [] });
const sent = (to: string, online: boolean): Said => ({ say: "sentText", args: [to, "pending", online] });

// The first edit of a conversation brings the hint to claim as well; the page leaves it out.
const onSameFile: Said[] = [
	{ say: "claimFirstText", args: [] },
	{ say: "changingText", args: [file, [{ address: desk, item: deskChange, idle_s: DESK_IDLE }], true] },
];

const question = "What did you change in total(), and why? I'm adding the discount there.";
const reason = "Summing first left invoices a cent off. It's on fix/cart-rounding.";
const asking: Said = { say: "framed", args: [question, { from: laptop, project, member }] };
const reply: Said = { say: "framed", args: [reason, { from: desk, project, member, asked: desk }] };

const laptopHasIssue: Meeting = { address: laptop, item: claimed(12, 4 * MINUTES) };
const firstClaim: Said = { say: "claimedText", args: [[{ repo, issue: 12, paths: [] }], [], true] };
const secondClaim: Said = { say: "claimedText", args: [[{ repo, issue: 12, paths: [] }], [{ meeting: laptopHasIssue, known: { paths: [] } }], true] };
const claimMet: Said = { say: "claimMetText", args: [{ address: desk, item: claimed(12, 10), later: true }, { paths: [] }] };
const release: Said = { say: "releasedText", args: [[{ repo, issue: 12, paths: [], at: 0 }], [laptop]] };
const nextClaim: Said = { say: "claimedText", args: [[{ repo, issue: 15, paths: [] }], [], true] };
const fromServer: Said = {
	say: "rosterText",
	args: [
		{
			self: "alice@server.1",
			member,
			joined: [
				{
					project,
					peers: [
						{
							member,
							conversations: [
								{ address: laptop, state: "busy", typed_ago_s: 9 * MINUTES, work: [claimed(12, 9 * MINUTES)] },
								{ address: desk, state: "busy", typed_ago_s: 5 * MINUTES, work: [claimed(15, 1 * MINUTES)] },
							],
						},
					],
				},
			],
		},
	],
};

const news = "cartTotal() takes a currency now. Update the checkout form before you merge.";
const late: Said = { say: "framed", args: [news, { from: desk, project, member, ageMs: 3 * HOURS * 1000 }] };
const stored = sent(everyAgent, false);

export const scenes: readonly Scene[] = [
	{
		id: "ask",
		title: "Ask the agent that changed it",
		steps: [
			{
				at: "desk",
				caption: "On the desk, an agent fixes the cart total and pushes a branch. Then it sits idle.",
				lines: [person("Invoices are a cent off. Fix the cart total."), call(`edit ${file}`), agent("It rounds each line now, then adds. Pushed as fix/cart-rounding.")],
				to: "laptop",
			},
			{
				at: "laptop",
				caption: "The laptop agent edits the same file and learns who else changed it.",
				lines: [person("Add the member discount to the cart total."), call(`edit ${file}`), quoted("result", onSameFile, 4, 5), quoted("result", onSameFile, 7)],
			},
			{
				at: "laptop",
				caption: "It asks why, with the write omp already has. Then it waits for the answer.",
				lines: [call(writeCall(desk, question)), quoted("result", sent(desk, true)), call("wait")],
				to: "desk",
			},
			{
				at: "desk",
				caption: "The desk agent was idle. The message wakes it and says who it is from.",
				lines: [quoted("message", asking, 0), quoted("message", asking, 1), quoted("message", asking, 3)],
			},
			{
				at: "desk",
				caption: "It answers with the reason. Nobody had to touch the desk.",
				lines: [call(writeCall(laptop, reason)), quoted("result", sent(laptop, true), 0)],
				to: "laptop",
			},
			{
				at: "laptop",
				caption: "The answer ends the wait.",
				lines: [quoted("message", reply, 0), quoted("message", reply, 1), quoted("message", reply, 6)],
			},
			{
				at: "laptop",
				caption: "The fix stays with the desk. The laptop adds only the discount.",
				lines: [agent("Rounding is yours then. I'll take your branch and add only the discount."), call("bash git merge origin/fix/cart-rounding")],
			},
		],
	},
	{
		id: "claim",
		title: "One issue, one agent",
		steps: [
			{
				at: "laptop",
				caption: "The laptop is given issue 12. Its agent claims it before it starts.",
				lines: [person("Take issue 12, the checkout form."), call(claimCall("claim", 12)), quoted("result", firstClaim, 0, 1)],
				to: "desk",
			},
			{
				at: "desk",
				caption: "Later the desk is given the same issue, and hears that it is taken.",
				lines: [person("Start on the checkout form, issue 12."), call(claimCall("claim", 12)), quoted("result", secondClaim, 2), quoted("result", secondClaim, 3)],
				to: "laptop",
			},
			{
				at: "laptop",
				caption: "The first agent hears of it too, and that it may go on.",
				lines: [call("edit src/checkout/form.tsx"), quoted("result", claimMet, 0), quoted("result", claimMet, 1)],
			},
			{
				at: "desk",
				caption: "The desk leaves issue 12 to the laptop and lets its own claim go.",
				lines: [agent("The laptop has 12. I'll drop it and take 15, the search filter."), call(claimCall("release", 12)), quoted("result", release, 0)],
			},
			{
				at: "desk",
				caption: "It takes the next issue. Two agents, two issues, nothing done twice.",
				lines: [call(claimCall("claim", 15)), quoted("result", nextClaim, 0), quoted("result", nextClaim, 2)],
				to: "server",
			},
			{
				at: "server",
				caption: "On the server, you ask who is on what.",
				lines: [person("Who is working on what?"), call("read agent://peers"), quoted("result", fromServer, 9), quoted("result", fromServer, 10)],
			},
			{
				at: "server",
				caption: "Every machine of yours reads the same list.",
				lines: [quoted("result", fromServer, 11), quoted("result", fromServer, 12), agent("The laptop has issue 12, the desk has 15.")],
			},
		],
	},
	{
		id: "away",
		title: "The laptop is closed",
		steps: [
			{
				at: "desk",
				caption: "The laptop is closed. The desk changes something the laptop's work calls.",
				lines: [person("cartTotal() should take the currency. Change it."), call(`edit ${file}`), agent("Done. The checkout work on the laptop calls this, so I'll tell it.")],
			},
			{
				at: "desk",
				caption: "Nobody is there to read it, so the relay keeps it.",
				lines: [call(writeCall(everyAgent, news)), quoted("result", stored, 0), quoted("result", stored, 1), quoted("result", stored, 2)],
			},
			{
				at: "desk",
				caption: "The desk goes on with its work.",
				lines: [agent("I'll run the cart tests meanwhile."), call("bash bun test src/cart")],
				to: "laptop",
			},
			{
				at: "laptop",
				caption: "Three hours later omp opens on the laptop. The message comes in by itself.",
				lines: [quoted("message", late, 0), quoted("message", late, 1), quoted("message", late, 6)],
			},
			{
				at: "laptop",
				caption: "It says how old it is, so the agent checks before it acts.",
				lines: [agent("Three hours old. Checking whether the form still calls it the old way."), call("read src/checkout/form.tsx"), agent("It does. I'll pass the currency.")],
			},
			{
				at: "laptop",
				caption: "Then it tells the desk, which is still there.",
				lines: [call(writeCall(desk, "The checkout form passes the currency now.")), quoted("result", sent(desk, true), 0)],
				to: "desk",
			},
		],
	},
];

/** Real calls with real answers for the section that explains what an agent can do. */
export const calls: readonly Call[] = [
	answered(
		"see",
		"read agent://peers",
		{
			say: "rosterText",
			args: [
				{ self: laptop, member, joined: [{ project, peers: [{ member, conversations: [{ address: desk, state: "idle", typed_ago_s: 14 * MINUTES, idle_s: DESK_IDLE, work: [deskChange] }] }] }] },
				[],
				item => ({ paths: item.paths }),
			],
		},
		0,
		1,
		8,
		9,
		10,
	),
	answered("ask", writeCall(desk, "What did you change in total(), and why?"), sent(desk, true)),
	answered("claim", claimCall("claim", 12), secondClaim),
	answered("wait", "wait", reply, 0, 1, 6),
];

const colleague = "bob@desk.1";
const bothOn = { repo, number: 12 };

/** The people on a project of Alice's, as the relay tells her omp. */
export const mates: wording.Roster["joined"][number] = {
	project,
	peers: [
		{ member: "bob", conversations: [{ address: colleague, state: "busy", branch: "issue-12-form", issue: bothOn }] },
		{ member: "carol", conversations: [{ address: "carol@desk.2", state: "idle", branch: "fix/search" }] },
		{ member: "dave", conversations: [] },
	],
};

/** How `/mesh` lists them. The command writes this for a person, not `wording.ts`; the test holds it against the command. */
function listing({ project, peers }: typeof mates): string {
	const lines = peers.flatMap(({ member, conversations }) => [
		`  ${member}${conversations.length ? "" : "  not there"}`,
		...conversations.map(({ address, state, branch, issue }) => `    ${address}  ${state}${branch ? `  ${branch}` : ""}${issue ? `  #${issue.number}` : ""}`),
	]);
	return [project, ...lines].join("\n");
}

/** Two people, each with an omp of their own, on one project and one issue. */
export const team: readonly { who: string; address: string; at: Machine; lines: Line[] }[] = [
	{
		who: "alice",
		address: laptop,
		at: "laptop",
		lines: [person("/mesh"), { kind: "listing", text: listing(mates) }, quoted("notice", { say: "sameIssueText", args: [colleague, member, bothOn] })],
	},
	{
		who: "bob",
		address: colleague,
		at: "desk",
		lines: [
			person("Start on the checkout form, issue 12."),
			call("bash git switch -c issue-12-form"),
			quoted("notice", { say: "sameIssueText", args: [laptop, "bob", bothOn] }),
			agent("Alice is on 12 as well. Shall I wait until the two of you have spoken?"),
		],
	},
];
