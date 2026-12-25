type Send = (from: string, to: string) => Promise<void>;

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise(done => {
		if (signal.aborted) return done();
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", () => {
			clearTimeout(timer);
			done();
		}, { once: true });
	});

/** Plays one scene: line by line in its terminals, a message crossing the sky where one is sent. */
class Player {
	readonly #root: HTMLElement;
	readonly #send: Send;
	readonly #still: boolean;
	readonly #steps: number;
	#at = 0;
	#paused = false;
	#visible = false;
	#run: AbortController | undefined;

	constructor(root: HTMLElement, still: boolean, send: Send) {
		this.#root = root;
		this.#still = still;
		this.#send = send;
		this.#steps = root.querySelectorAll(".play-captions li").length;
		root.querySelector("[data-play-toggle]")?.addEventListener("click", () => this.#toggle());
		root.querySelector("[data-play-back]")?.addEventListener("click", () => this.#jump(this.#at - 1));
		root.querySelector("[data-play-on]")?.addEventListener("click", () => this.#jump(this.#at + 1));
		root.addEventListener("tab-shown", event => {
			if ((event as CustomEvent<boolean>).detail) this.#begin();
			else this.#stop();
		});
		for (const terminal of root.querySelectorAll<HTMLElement>(".term")) {
			let step = "";
			for (const line of terminal.querySelectorAll<HTMLElement>("li")) {
				if (line.dataset.step !== step) line.dataset.first = "";
				step = line.dataset.step ?? "";
			}
		}
		if (still) {
			// Nothing moves by itself: the whole scene is there, and the buttons walk through what it means.
			this.#pause(true);
			this.#show(this.#steps - 1);
			this.#point(0);
		} else this.#show(-1);
	}

	/** Called when the section comes into view or leaves it. */
	see(visible: boolean): void {
		this.#visible = visible;
		if (this.#root.dataset.active !== "true" || this.#still) return;
		if (visible && !this.#paused && !this.#run) void this.#play();
		else if (!visible) this.#stop();
	}

	#begin(): void {
		if (this.#still) return;
		this.#at = 0;
		this.#pause(false);
		this.#show(-1);
		if (this.#visible) void this.#play();
	}

	#stop(): void {
		this.#run?.abort();
		this.#run = undefined;
	}

	#pause(on: boolean): void {
		this.#paused = on;
		if (on) this.#root.dataset.paused = "";
		else delete this.#root.dataset.paused;
		this.#root.querySelector("[data-play-toggle]")?.setAttribute("aria-label", on ? "Play" : "Pause");
	}

	#toggle(): void {
		if (!this.#paused) {
			this.#stop();
			this.#pause(true);
			return;
		}
		if (this.#still) return this.#jump(this.#at + 1);
		this.#pause(false);
		if (this.#at >= this.#steps - 1 && this.#shown(this.#at)) this.#begin();
		else void this.#play();
	}

	#jump(to: number): void {
		this.#stop();
		this.#pause(true);
		this.#at = Math.min(this.#steps - 1, Math.max(0, to));
		if (this.#still) this.#point(this.#at);
		else this.#show(this.#at);
	}

	/** With everything on the screen, this moves each terminal to where the step's lines begin. */
	#point(step: number): void {
		this.#caption(step);
		const first = this.#lines(step)[0];
		const list = first?.parentElement;
		if (first && list) list.scrollTop = first.offsetTop - list.offsetTop - 26;
	}

	#lines(step: number): HTMLElement[] {
		return [...this.#root.querySelectorAll<HTMLElement>(`.term-lines li[data-step="${step}"]`)];
	}

	#shown = (step: number): boolean => this.#lines(step).every(line => !line.hidden);

	/** Everything up to and with this step, and nothing after it. */
	#show(last: number): void {
		for (const line of this.#root.querySelectorAll<HTMLElement>(".term-lines li")) line.hidden = Number(line.dataset.step) > last;
		for (const list of this.#root.querySelectorAll<HTMLElement>(".term-lines")) list.scrollTop = list.scrollHeight;
		this.#caption(Math.max(0, last));
	}

	#caption(step: number): void {
		const talking = this.#lines(step)[0]?.closest<HTMLElement>(".term");
		for (const terminal of this.#root.querySelectorAll<HTMLElement>(".term")) {
			if (terminal === talking && this.#at < this.#steps) terminal.dataset.talking = "";
			else delete terminal.dataset.talking;
		}
		for (const item of this.#root.querySelectorAll<HTMLElement>(".play-captions li")) {
			if (Number(item.dataset.step) === step) item.dataset.now = "";
			else delete item.dataset.now;
		}
		for (const tick of this.#root.querySelectorAll<HTMLElement>(".play-ticks i")) {
			if (Number(tick.dataset.step) <= step) tick.dataset.done = "";
			else delete tick.dataset.done;
		}
	}

	async #type(line: HTMLElement, signal: AbortSignal): Promise<void> {
		const text = line.querySelector<HTMLElement>(".term-text");
		const full = text?.textContent ?? "";
		if (!text) return;
		const cursor = document.createElement("i");
		cursor.className = "cursor";
		const each = Math.min(26, 1500 / full.length);
		for (let i = 1; i <= full.length && !signal.aborted; i += 2) {
			text.replaceChildren(full.slice(0, i), cursor);
			await wait(each * 2, signal);
		}
		text.replaceChildren(full);
	}

	async #play(): Promise<void> {
		this.#stop();
		const run = new AbortController();
		this.#run = run;
		const { signal } = run;
		if (this.#shown(this.#at) && this.#at < this.#steps - 1) this.#at++;
		for (; this.#at < this.#steps; this.#at++) {
			const step = this.#at;
			this.#caption(step);
			const lines = this.#lines(step);
			await wait(420, signal);
			for (const line of lines) {
				if (signal.aborted) return this.#settle(step);
				line.hidden = false;
				const list = line.parentElement;
				if (list) list.scrollTop = list.scrollHeight;
				if (line.dataset.kind === "person") await this.#type(line, signal);
				await wait(line.dataset.kind === "call" ? 620 : 380, signal);
			}
			if (signal.aborted) return this.#settle(step);
			const { from, to } = this.#root.querySelector<HTMLElement>(`.play-captions li[data-step="${step}"]`)?.dataset ?? {};
			const read = lines.reduce((sum, line) => sum + (line.textContent?.length ?? 0), 0);
			await wait(Math.min(3600, 700 + read * 13), signal);
			if (signal.aborted) return;
			if (from && to) await this.#send(from, to);
			if (signal.aborted) return;
		}
		this.#at = this.#steps - 1;
		for (const other of this.#root.querySelectorAll<HTMLElement>(".term")) delete other.dataset.talking;
		this.#run = undefined;
		this.#pause(true);
	}

	/** Interrupted in the middle of a step: it stands there whole when somebody comes back. */
	#settle(step: number): void {
		if (step === this.#at) for (const line of this.#lines(step)) line.hidden = false;
	}
}

export function initPlays(still: boolean, send: Send): void {
	const plays = [...document.querySelectorAll<HTMLElement>("[data-play]")].map(root => new Player(root, still, send));
	const section = document.querySelector(".talk .play-panels")?.closest("section");
	if (!section) return;
	new IntersectionObserver(([entry]) => {
		for (const play of plays) play.see(entry?.isIntersecting ?? false);
	}, { rootMargin: "-30% 0px -30% 0px" }).observe(section);
}
