/**
 * A real Chrome or Chromium, driven by the clicks and keys a person uses. `chrome` is absent where none is installed
 * (`BUN_CHROME_PATH` names one that is elsewhere), and the browser tests then skip.
 */
export const chrome = process.env.BUN_CHROME_PATH ?? ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].map(name => Bun.which(name)).find(Boolean);
if (!chrome) console.log("console browser tests skipped: no Chrome or Chromium found; set BUN_CHROME_PATH to one");

const WAIT_MS = 5000;

export class Browser {
	#marks = 0;

	/** `errors`: everything the browser complained about since it was opened. */
	private constructor(
		readonly view: Bun.WebView,
		readonly errors: string[],
	) {}

	static async open(): Promise<Browser> {
		const said: string[] = [];
		// `url: false`: always a fresh headless browser, never the one somebody has open. `console.*` calls arrive only
		// through this option, everything else as a protocol event.
		const view = new Bun.WebView({
			backend: { type: "chrome", url: false, path: chrome ?? undefined },
			width: 1280,
			height: 900,
			console: (type: string, ...args: unknown[]) => {
				if (type === "error" || type === "warning" || type === "warn") said.push(args.join(" "));
			},
		});
		const browser = new Browser(view, said);
		await view.navigate("about:blank");
		// A protocol event arrives as a MessageEvent, which without the DOM library has no type to name in the listener.
		const on = <T>(name: string, handle: (data: T) => void) => view.addEventListener(name, (event: Event) => handle((event as Event & { data: T }).data));
		on<{ exceptionDetails: { text: string } }>("Runtime.exceptionThrown", data => browser.errors.push(data.exceptionDetails.text));
		// Failed loads and what the content security policy blocks are logged by the browser itself.
		on<{ entry: { level: string; text: string; url?: string } }>("Log.entryAdded", data => {
			if (data.entry.level === "error") browser.errors.push(`${data.entry.text} ${data.entry.url ?? ""}`);
		});
		await view.cdp("Runtime.enable");
		await view.cdp("Log.enable");
		return browser;
	}

	/**
	 * Waits in the page itself until the expression is true there. By timer: a tab that another one has come in front of
	 * draws no frames, and a wait for one would never end.
	 */
	async until(expression: string, what: string): Promise<void> {
		const seen = await this.view.evaluate<boolean>(`new Promise(resolve => {
			const end = performance.now() + ${WAIT_MS};
			const look = () => (${expression}) ? resolve(true) : performance.now() > end ? resolve(false) : setTimeout(look, 10);
			look();
		})`);
		if (!seen) throw new Error(`never saw ${what}; the page says:\n${await this.text()}`);
	}

	/** Loads `url` as a fresh page: a change of the fragment alone would load nothing. */
	async load(url: string): Promise<void> {
		await this.view.navigate("about:blank");
		await this.view.navigate(url);
	}

	see(text: string): Promise<void> {
		return this.until(`document.body.innerText.includes(${JSON.stringify(text)})`, `“${text}”`);
	}

	/** Clicks the button, link or tick box of this name, in the topmost open dialog if there is one. */
	async click(name: string): Promise<void> {
		const mark = String(++this.#marks);
		await this.until(
			`(() => {
				const scope = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document;
				const found = [...scope.querySelectorAll("button, a, [role=radio], label.check")].find(element => !element.disabled && element.checkVisibility({ visibilityProperty: true }) && element.textContent.trim() === ${JSON.stringify(name)});
				found?.setAttribute("data-test", "${mark}");
				return Boolean(found);
			})()`,
			`a button or link “${name}”`,
		);
		// A press is made in the tab in front, whichever another tab of a test left there.
		await this.view.cdp("Page.bringToFront");
		// A click waits for the element to be in the viewport, and does not bring it there itself.
		await this.view.scrollTo(`[data-test="${mark}"]`);
		await this.view.click(`[data-test="${mark}"]`).catch(async (cause: unknown) => {
			throw new Error(`could not press “${name}”: ${cause}; the page says:\n${await this.text()}`);
		});
	}

	/** What the page says, for a failure to show. */
	text(): Promise<string> {
		return this.view.evaluate<string>("document.body.innerText");
	}

	/**
	 * Presses the button that sends the open dialog, also when something came over the dialog meanwhile, as when the
	 * page's own reading finds the session gone before the press does.
	 */
	async send(): Promise<void> {
		await this.view.evaluate(`document.querySelector("dialog[open] button[type=submit]").click()`);
	}

	/** Focuses the field of this label, in the open dialog if there is one. */
	async focus(label: string): Promise<void> {
		await this.until(
			`(() => {
				const scope = document.querySelector("dialog[open]") ?? document;
				const found = [...scope.querySelectorAll("label")].find(element => element.textContent.trim().startsWith(${JSON.stringify(label)}));
				const control = found && (found.control ?? found.querySelector("input, select, textarea"));
				control?.focus();
				return Boolean(control);
			})()`,
			`a field “${label}”`,
		);
	}

	async fill(label: string, text: string): Promise<void> {
		await this.focus(label);
		await this.view.type(text);
	}

	async choose(label: string, option: string): Promise<void> {
		await this.focus(label);
		await this.until(
			`(() => {
				const select = document.activeElement;
				const found = [...select.options].find(each => each.textContent === ${JSON.stringify(option)});
				if (!found) return false;
				Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, found.value);
				select.dispatchEvent(new Event("change", { bubbles: true }));
				return true;
			})()`,
			`an option “${option}”`,
		);
	}

	/** Every dialog is closed: what it asked for was done. */
	closed(): Promise<void> {
		return this.until(`!document.querySelector("dialog[open]")`, "the dialog closing");
	}

	async go(page: string): Promise<void> {
		await this.view.evaluate(`location.hash = ${JSON.stringify(page)}`);
	}

	/** Keeps the answers to `held` back while `open` brings up a page or a dialog, until `window.answer()`; waits for the rest. */
	async openWithout(held: string, open: () => Promise<void>): Promise<void> {
		await this.view.evaluate(`(real => {
			const { promise, resolve } = Promise.withResolvers();
			let asked = false, under = 0, last = performance.now();
			window.fetch = async (url, init) => {
				if (String(url).includes(${JSON.stringify(held)})) (asked = true), await promise;
				under++;
				return real(url, init).finally(() => (under--, (last = performance.now())));
			};
			window.answer = () => ((last = performance.now()), resolve());
			window.quiet = () => asked && under === 0 && performance.now() - last > 100;
		})(window.fetch.bind(window))`);
		await open();
		await this.until("window.quiet()", `everything but ${held}`);
	}

	/**
	 * What can be pressed while the answers to `held` are late, which is returned, is still under the pointer once they are
	 * there: in the dialog in front if there is one, on the page if not.
	 */
	async staysPut(held: string, open: () => Promise<void>): Promise<string[]> {
		await this.openWithout(held, open);
		// A card slides in as it appears: places are read once that is over.
		const still = `Promise.all(document.getAnimations().filter(a => a.animationName === "rise").map(a => a.finished.catch(() => {})))`;
		const before = await this.view.evaluate<string[]>(`${still}.then(() => {
			const scope = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.querySelector("main");
			window.before = [...scope.querySelectorAll("a, button, input")].filter(each => each.checkVisibility({ visibilityProperty: true })).map(each => {
				const { left, top, width, height } = each.getBoundingClientRect();
				return { each, name: each.textContent.trim() || each.ariaLabel || each.labels?.[0]?.textContent, x: left + scrollX + width / 2, y: top + scrollY + height / 2 };
			});
			return window.before.map(({ name }) => name);
		})`);
		await this.view.evaluate("window.answer()");
		await this.until(`window.quiet() && !document.querySelector(".skeleton")`, `the page with ${held}`);
		const moved = await this.view.evaluate<string[]>(`${still}.then(() => window.before.filter(({ each, x, y }) => {
			const { left, right, top, bottom } = each.getBoundingClientRect();
			return each.isConnected && (x < left + scrollX || x > right + scrollX || y < top + scrollY || y > bottom + scrollY);
		}).map(({ name }) => name))`);
		if (moved.length > 0) throw new Error(`no longer under the pointer once ${held} was there: ${moved.join(", ")}`);
		return before;
	}

	/** Takes the complaints that were the point of a test off the list; whatever else is there stays. */
	forgive(pattern: RegExp): void {
		for (let i = this.errors.length - 1; i >= 0; i--) if (pattern.test(this.errors[i])) this.errors.splice(i, 1);
	}

	/** Opens a one-time link as somebody who is not signed in does, and presses the button on it. */
	async signIn(link: string): Promise<void> {
		await this.load(link);
		await this.click("Sign in");
		await this.until(`document.querySelector(".app main h1") !== null`, "the console");
		// Who is here was asked first, and nobody was; the browser logs that answer.
		this.forgive(SIGNED_OUT);
	}
}

/** What the browser logs when the page asks who is signed in and nobody is. */
export const SIGNED_OUT = / 401 .*\/api\/v1\/me$/;

/**
 * Opens `url` in a browser of its own, with its own cookies and storage, and returns what its page says once `text` is
 * on it. A process of its own, since one process has one Chrome, whose views share their cookies.
 */
export async function inAnotherProfile(url: string, text: string): Promise<string> {
	const script = `
		import { Browser } from ${JSON.stringify(import.meta.path)};
		const browser = await Browser.open();
		await browser.load(${JSON.stringify(url)});
		await browser.see(${JSON.stringify(text)});
		console.log(await browser.view.evaluate("document.body.innerText"));
		browser.view.close();
		process.exit(0);
	`;
	const run = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
	if (code !== 0) throw new Error(err || out);
	return out;
}
