/** A person's inbox belongs to one welcomed connection. It never contributes to a prompt or to /mesh take. */
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { type ClientFrameOf, MAX_RUN_AGE_MS, type RelayFrameOf } from "@omp-mesh/protocol";
import type { Inbound } from "./inbound";
import { LATE, within } from "./late";

type Page = RelayFrameOf<"inbox">;
type Request = ClientFrameOf<"inbox" | "preview" | "decide" | "policy" | "revoke">;
type Reply = RelayFrameOf<"inbox" | "preview" | "decision">;
type Mail = Pick<Inbound, "preview" | "authorize" | "cancelAuthorization" | "policy">;
type Screen = Pick<ExtensionCommandContext, "mode" | "ui">;
const PAGE_SIZE = 50;
const MODE = { ask: "Ask once", queue: "Queue every message", automatic: "Automatic" };
const FAILED = {
	busy: "the message is busy. Nothing changed; try /mesh inbox again",
	expired: "the wake window expired. You can still read the message in /mesh inbox until it is 24 hours old",
	unavailable: "that is no longer available here. Open /mesh inbox again",
};
const CHANGED = "the connection changed. Open /mesh inbox again";

/** In the TUI, select forwards the question to collaboration guests. searchSelect is local only
 * (omp 19.8.9 extension-ui-controller.ts:601-620,1573-1599). Other hosts answer over their UI channel. */
function choose({ ui, mode }: Screen, title: string, choices: string[], signal: AbortSignal): Promise<string | undefined> {
	if (mode !== "tui") return ui.select(title, choices, { signal });
	if (!ui.searchSelect) throw new Error("update omp to use the local inbox");
	return ui.searchSelect(title, {
		async search(query) {
			const match = query.toLowerCase();
			return { items: choices.filter(label => label.toLowerCase().includes(match)).map(label => ({ label, value: label })) };
		},
	}, { signal });
}

/** Draw the already verified, terminal-safe text as rows, not markup. Never put it in a TUI dialog title:
 * omp reports those as blocked status (19.8.9 extension-ui-controller.ts:1972-2014). */
function readHere({ ui }: Screen, heading: string, text: string, signal: AbortSignal): Promise<boolean> {
	return ui.custom<boolean>((host, _theme, _keys, done) => {
		let columns = 0;
		let lines: string[] = [];
		let top = 0;
		let height = 1;
		return {
			render(width: number) {
				if (columns !== width) {
					columns = width;
					lines = Bun.wrapAnsi(text, Math.max(1, width - 2), { hard: true, trim: false }).split("\n");
				}
				height = Math.max(1, host.size().rows - 4);
				top = Math.max(0, Math.min(top, lines.length - height));
				return [heading, "", ...lines.slice(top, top + height).map(line => `│ ${line}`), "", `Esc close · Enter continue · ↑↓ scroll · PgUp/PgDn · ${top + 1}–${Math.min(top + height, lines.length)} of ${lines.length}`];
			},
			handleInput(key: string) {
				if (key === "\x1b" || key === "q" || key === "\x03") return done(false);
				if (key === "\r" || key === "\n") return done(true);
				if (key === "\x1b[A" || key === "k") top--;
				else if (key === "\x1b[B" || key === "j") top++;
				else if (key === "\x1b[5~" || key === "b") top -= height;
				else if (key === "\x1b[6~" || key === " ") top += height;
				else return;
				host.requestRender();
			},
		};
	}, { overlay: true, fullscreen: true, signal });
}

export class Inbox {
	readonly #member: string;
	readonly #send: (frame: Request) => boolean;
	readonly #mail: Mail;
	#connection = new AbortController();
	#open = false;
	#pending?: { id: string; reply: PromiseWithResolvers<Reply> };
	#summary?: Pick<Page, "count" | "own" | "others">;

	constructor(member: string, send: (frame: Request) => boolean, mail: Mail) {
		this.#member = member;
		this.#send = send;
		this.#mail = mail;
	}

	get count(): number {
		return this.#summary?.count ?? 0;
	}

	#interrupt(): void {
		this.#connection.abort();
		this.#pending?.reply.reject(new Error(CHANGED));
	}

	close(): void {
		this.#interrupt();
		this.#summary = undefined;
	}

	/** Access changed on a live connection. Retain its summary: the relay sends another only if it changed. */
	cancel(): void {
		this.#interrupt();
		this.#connection = new AbortController();
	}

	receive(frame: Reply): boolean {
		if (frame.t === "inbox" && frame.request === undefined) {
			this.#summary = { count: frame.count, own: frame.own, others: frame.others };
			this.#mail.policy(frame.own, frame.others);
			return false;
		}
		if (!this.#pending || frame.request !== this.#pending.id) return false;
		this.#pending.reply.resolve(frame);
		return frame.t === "decision" && frame.result === "ok";
	}

	/** There is only one open dialog, and one round trip per step. A late answer cannot settle the next step. */
	async #ask(frame: Request): Promise<Reply> {
		if (this.#connection.signal.aborted) throw new Error(CHANGED);
		const reply = Promise.withResolvers<Reply>();
		this.#pending = { id: frame.request, reply };
		const authorize = frame.t === "decide" && frame.action !== "dismiss";
		try {
			if (authorize) this.#mail.authorize(frame.delivery);
			if (!this.#send(frame)) throw new Error(CHANGED);
			const answer = await within(reply.promise, 5000);
			if (answer === LATE) throw new Error("the relay did not answer in time. Check /mesh inbox again");
			if (answer.t === "decision" && answer.result !== "ok") throw new Error(FAILED[answer.result]);
			if (answer.t !== (frame.t === "inbox" || frame.t === "preview" ? frame.t : "decision")) throw new Error("the relay gave an unexpected inbox answer");
			return answer;
		} catch (error) {
			if (authorize) this.#mail.cancelAuthorization(frame.delivery);
			throw error;
		} finally {
			this.#pending = undefined;
		}
	}

	async show(ctx: Screen): Promise<void> {
		if (this.#open) throw new Error("the inbox is already open");
		this.#open = true;
		try {
			let offset = 0;
			const { signal } = this.#connection;
			while (!signal.aborted) {
				const page = await this.#ask({ t: "inbox", offset, request: crypto.randomUUID() });
				if (page.t !== "inbox") return;
				const messages = page.items.map(({ from, project, sent_at, expired }, index) => `${offset + index + 1}. ${from} on ${project}${expired ? " (read only)" : ""} · ${new Date(sent_at).toLocaleString()}`);
				const revoke = page.allowances.map(({ member, project }) => `Revoke ${member} on ${project}`);
				const options = [...messages, "Settings", ...revoke];
				if (offset > 0) options.push("Previous page");
				if (page.count > offset + PAGE_SIZE || page.more_allowances) options.push("Next page");
				const picked = await choose(ctx, `Inbox · ${page.count} message(s) · ${this.#member}`, options, signal);
				if (!picked || signal.aborted || !options.includes(picked)) return;
				if (picked === "Next page") offset += PAGE_SIZE;
				else if (picked === "Previous page") offset -= PAGE_SIZE;
				else if (picked === "Settings") return await this.#settings(ctx, page);
				else {
					const item = page.items[messages.indexOf(picked)];
					if (item) return await this.#preview(ctx, item);
					const { member, project } = page.allowances[revoke.indexOf(picked)];
					if (!await ctx.ui.confirm(`${picked}?`, "This removes the allowance across your verified devices. Automatic devices still accept messages.", { signal }) || signal.aborted) return;
					await this.#ask({ t: "revoke", member, project, request: crypto.randomUUID() });
					ctx.ui.notify(`Removed the allowance for ${member} on ${project}.`);
					return;
				}
			}
		} finally {
			this.#open = false;
		}
	}

	async #settings(ctx: Screen, { own, others }: Page): Promise<void> {
		const { signal } = this.#connection;
		const people = `Other people's agents: ${MODE[others]}`;
		const mine = `My own agents: ${MODE[own]}`;
		const which = await choose(ctx, "Message settings for this device", [people, mine], signal);
		if (signal.aborted || (which !== people && which !== mine)) return;
		const current = which === people ? MODE[others] : MODE[own];
		const modes = [current, ...(which === people ? [MODE.ask] : []), MODE.queue, MODE.automatic].filter((mode, i, all) => all.indexOf(mode) === i);
		const choice = await choose(ctx, `${which}\nQueue overrides allowances. Automatic lets messages wake your agent without asking.`, modes, signal);
		if (!choice || choice === current || !modes.includes(choice) || signal.aborted) return;
		if (this.#summary && (own !== this.#summary.own || others !== this.#summary.others)) throw new Error("settings changed elsewhere. Open /mesh inbox again");
		const selected = choice === MODE.automatic ? "automatic" : "queue";
		await this.#ask({ t: "policy", own: which === mine ? selected : own, others: which === mine ? others : choice === MODE.ask ? "ask" : selected, request: crypto.randomUUID() });
		ctx.ui.notify(`Message settings saved for this device: ${choice}.`);
	}

	async #preview(ctx: Screen, item: Page["items"][number]): Promise<void> {
		const { signal } = this.#connection;
		const { delivery, project, from, sent_at } = item;
		const reply = await this.#ask({ t: "preview", delivery, request: crypto.randomUUID() });
		if (reply.t !== "preview") return;
		const { envelope } = reply;
		if (envelope.id !== delivery || envelope.project !== project || envelope.from !== from || envelope.sent_at !== sent_at) throw new Error("the message did not match the inbox");
		const text = await this.#mail.preview(envelope);
		if (signal.aborted) return;
		if (text === undefined) throw new Error("this machine could not verify and open the message");
		const { member } = envelope.sender;
		const expired = item.expired || (member !== this.#member && Date.now() - sent_at >= MAX_RUN_AGE_MS);
		const allow = `Allow ${member} on ${project}`;
		const heading = `From ${from} on ${project}${expired ? " · wake window expired, read only" : ""}`;
		const actions = ["Close"];
		if (!expired) {
			actions.push("Accept once");
			if (member !== this.#member) actions.push(allow);
			actions.push("Dismiss");
		}
		let picked: string | undefined;
		try {
			if (ctx.mode === "tui" && (!await readHere(ctx, heading, text, signal) || expired || signal.aborted)) return;
			const notice = expired ? "" : `\nAccepting can start your agent.${member === this.#member ? "" : " Allow applies across verified devices set to Ask once."}`;
			picked = await choose(ctx, `${heading}${ctx.mode === "tui" ? "" : `\n│ ${text.replaceAll("\n", "\n│ ")}\n`}${notice}`, actions, signal);
		} catch {
			// The UI host's error can quote what it tried to show. Notices live in the transcript.
			if (signal.aborted) return;
			throw new Error("could not show the preview");
		}
		if (signal.aborted) throw new Error(CHANGED);
		if (expired || !picked || picked === "Close" || !actions.includes(picked)) return;
		const action = picked === allow ? "allow" : picked === "Accept once" ? "accept" : "dismiss";
		await this.#ask({ t: "decide", delivery, action, request: crypto.randomUUID() });
		ctx.ui.notify(action === "dismiss" ? "Message dismissed." : action === "allow" ? `Allowed ${member} on ${project}. Delivery still needs a fresh check.` : "Accepted once. Delivery still needs a fresh check.");
	}
}
