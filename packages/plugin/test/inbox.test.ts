import { expect, test } from "bun:test";
import type { ExtensionCustomFactory, ExtensionRows, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ClientFrameOf, Envelope, RelayFrameOf } from "@omp-mesh/protocol";
import { Inbox } from "../src/inbox";

type Page = RelayFrameOf<"inbox">;
type Request = ClientFrameOf<"inbox" | "preview" | "policy" | "decide" | "revoke">;
type Screen = Parameters<Inbox["show"]>[0];
const page: Page = { t: "inbox", count: 1, items: [], allowances: [], more_allowances: false, own: "automatic", others: "ask" };
const id = crypto.randomUUID();
const item = { delivery: id, from: "bob@desktop.1", project: "web", sent_at: Date.now(), expired: false };
const preview = "This belongs only on the recipient's screen.";

/** Play the relay on one connection. An offer can arrive synchronously in response to a decision. */
function open(changes: Partial<Page> = {}, result: RelayFrameOf<"decision">["result"] = "ok") {
	const sent: Request[] = [];
	const events: string[] = [];
	const shown: string[] = [];
	const notices: string[] = [];
	const envelope = { id, from: item.from, project: item.project, sent_at: item.sent_at, accepted_at: item.sent_at, sender: { member: "bob" } } as Envelope;
	const inbox = new Inbox("alice", frame => {
		sent.push(frame);
		const { request } = frame;
		if (frame.t === "inbox") {
			// Neither an update nor a late page from another request can be mistaken for this one.
			inbox.receive({ ...page, request: crypto.randomUUID(), items: [] });
			inbox.receive({ ...page, own: changes.own ?? page.own, others: changes.others ?? page.others });
			inbox.receive({ ...page, items: [item], ...changes, request });
		} else if (frame.t === "preview") inbox.receive({ t: "preview", envelope, request });
		else {
			if (frame.t === "decide") events.push(frame.action);
			inbox.receive({ t: "decision", request, result });
		}
		return true;
	}, {
		policy(own, others) { events.push(`${own} ${others}`); },
		async preview() { events.push("verified"); return preview; },
		authorize(delivery) { events.push(`authorize ${delivery}`); },
		cancelAuthorization(delivery) { events.push(`cancel ${delivery}`); },
	});
	const screen = (...answers: string[]): Screen => ({
		mode: "rpc",
		ui: {
			async select(title: string, options: string[]) {
				shown.push(title, ...options);
				const answer = answers.shift();
				return answer === "first" ? options[0] : answer;
			},
			async confirm() { return true; },
			notify(text: string) { notices.push(text); },
		},
	} as unknown as Screen);
	return { inbox, screen, events, sent, shown, notices, envelope };
}

test("a verified preview is not a decision and is never put in a notice", async () => {
	const { inbox, screen, events, sent, shown, notices } = open();
	await inbox.show(screen("first"));
	expect(shown.join(" ")).toContain(preview);
	expect(notices).toEqual([]);
	expect(events).toEqual(["automatic ask", "verified"]);
	expect(sent.map(frame => frame.t)).toEqual(["inbox", "preview"]);
});

test("the response must identify the message that the person picked", async () => {
	const { inbox, screen, events, envelope, shown } = open();
	envelope.project = "docs";
	await expect(inbox.show(screen("first", "Accept once"))).rejects.toThrow("did not match");
	expect(events).toEqual(["automatic ask"]);
	expect(shown.join(" ")).not.toContain(preview);
});

test("only acceptance arms an incoming offer, before sending the decision; failure disarms it", async () => {
	const { inbox, screen, events, notices } = open({}, "busy");
	await expect(inbox.show(screen("first", "Allow bob on web"))).rejects.toThrow("busy");
	expect(events).toEqual(["automatic ask", "verified", `authorize ${id}`, "allow", `cancel ${id}`]);
	expect(notices).toEqual([]);
	const dismiss = open();
	await dismiss.inbox.show(dismiss.screen("first", "Dismiss"));
	expect(dismiss.events).toEqual(["automatic ask", "verified", "dismiss"]);
});

test("the UI cannot accept an expired preview or create an allowance for one's own device", async () => {
	const expired = open({ items: [{ ...item, expired: true }] });
	await expired.inbox.show(expired.screen("first", "Accept once"));
	expect(expired.shown.join(" ")).toContain(preview);
	expect(expired.shown).not.toContain("Accept once");
	expect(expired.sent.some(frame => frame.t === "decide")).toBe(false);
	const own = open({ own: "queue", items: [{ ...item, from: "alice@desktop.1" }] });
	own.envelope.from = "alice@desktop.1";
	own.envelope.sender.member = "alice";
	await own.inbox.show(own.screen("first", "Allow alice on web"));
	expect(own.shown).not.toContain("Allow alice on web");
	expect(own.sent.some(frame => frame.t === "decide")).toBe(false);
});

test("a lagging relay wall clock on accepted_at does not mark a fresh preview read only", async () => {
	const fresh = open();
	fresh.envelope.accepted_at = Date.now() - 15 * 60_000;
	await fresh.inbox.show(fresh.screen("first", "Accept once"));
	expect(fresh.shown).toContain("Accept once");
	expect(fresh.events).toEqual(["automatic ask", "verified", `authorize ${id}`, "accept"]);
});

test("a disconnect ends outstanding requests and makes an old selection harmless", async () => {
	const { inbox, screen, sent } = open();
	const ctx = screen("first");
	const pick = ctx.ui.select;
	ctx.ui.select = async (title, choices) => {
		if (!title.includes(preview)) return pick(title, choices);
		inbox.close();
		return "Accept once";
	};
	await expect(inbox.show(ctx)).rejects.toThrow("connection changed");
	expect(inbox.count).toBe(0);
	expect(sent.some(frame => frame.t === "decide")).toBe(false);
	const offline = new Inbox("alice", () => true, { policy() {}, authorize() {}, cancelAuthorization() {}, async preview() { return undefined; } });
	const pending = offline.show(screen());
	offline.close();
	await expect(pending).rejects.toThrow("connection changed");
});

test("the device's other rule survives a change; revocation names one member and one project", async () => {
	const { inbox, screen, sent } = open({ own: "queue", allowances: [{ member: "bob", project: "docs" }, { member: "bob", project: "web" }] });
	await inbox.show(screen("Settings", "Other people's agents: Ask once", "Automatic"));
	expect(sent.at(-1)).toMatchObject({ t: "policy", own: "queue", others: "automatic" });
	await inbox.show(screen("Revoke bob on web"));
	expect(sent.at(-1)).toMatchObject({ t: "revoke", member: "bob", project: "web" });
});

test("allowances are paged even when there are no more messages", async () => {
	const { inbox, screen, sent } = open({ more_allowances: true, allowances: [{ member: "bob", project: "docs" }] });
	await inbox.show(screen("Next page", "Revoke bob on docs"));
	expect(sent[1]).toMatchObject({ t: "inbox", offset: 50 });
	expect(sent.at(-1)).toMatchObject({ t: "revoke", member: "bob", project: "docs" });
});

test("a stale settings dialog cannot undo a newer queue policy on the same device", async () => {
	const { inbox, screen, sent } = open();
	const ctx = screen("Settings", "Other people's agents: Ask once", "Automatic");
	const pick = ctx.ui.select;
	ctx.ui.select = async (title, choices) => {
		const choice = await pick(title, choices);
		if (choice === "Automatic") inbox.receive({ ...page, own: "queue" });
		return choice;
	};
	await expect(inbox.show(ctx)).rejects.toThrow("settings changed elsewhere");
	expect(sent.some(frame => frame.t === "policy")).toBe(false);
});

test("TUI guests get neither the preview nor a vote, and a long preview can be read to the end", async () => {
	const { inbox, screen, shown, events, notices } = open();
	const ctx = screen();
	const titles: string[] = [];
	const read: string[] = [];
	let step = 0;
	const tui = {
		mode: "tui",
		ui: {
			...ctx.ui,
			async searchSelect(title: string, source: { search(query: string): Promise<{ items: { value: string }[] }> }) {
				titles.push(title);
				const { items } = await source.search("");
				return step++ === 0 ? items[0].value : items.find(item => item.value === "Accept once")?.value;
			},
			async custom(factory: ExtensionCustomFactory<boolean>) {
				const host = { requestRender() {}, size: () => ({ rows: 6, columns: 14 }) } as ExtensionUiHost;
				const view = await factory(host, {} as never, {} as never, () => {}) as ExtensionRows;
				for (let i = 0; i < 4; i++) {
					read.push(...view.render(14));
					view.handleInput?.(" ");
				}
				return true;
			},
		},
	} as unknown as Screen;
	await inbox.show(tui);
	expect(shown).toEqual([]);
	expect([...titles, ...notices].join(" ")).not.toContain(preview);
	expect(read.join(" ")).toContain("screen.");
	expect(events).toEqual(["automatic ask", "verified", `authorize ${id}`, "accept"]);
});
