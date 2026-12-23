/**
 * The main things an owner does on the console, in a real browser against a real relay: by the same clicks and keys a
 * person uses, with nothing on the console's error log at the end. Skipped where no Chrome or Chromium is installed
 * (`BUN_CHROME_PATH` names one that is elsewhere).
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Mesh } from "../../relay/test/harness";

const chrome = process.env.BUN_CHROME_PATH ?? ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].map(name => Bun.which(name)).find(Boolean);
if (!chrome) console.log("console browser tests skipped: no Chrome or Chromium found; set BUN_CHROME_PATH to one");

const WAIT_MS = 5000;

class Browser {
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

	/** Waits, frame by frame in the page itself, until the expression is true there. */
	async until(expression: string, what: string): Promise<void> {
		const seen = await this.view.evaluate<boolean>(`new Promise(resolve => {
			const end = performance.now() + ${WAIT_MS};
			const look = () => (${expression}) ? resolve(true) : performance.now() > end ? resolve(false) : requestAnimationFrame(look);
			look();
		})`);
		if (!seen) throw new Error(`never saw ${what}; the page says:\n${await this.view.evaluate("document.body.innerText")}`);
	}

	/** Loads `url` as a fresh page: a change of the fragment alone would load nothing. */
	async load(url: string): Promise<void> {
		await this.view.navigate("about:blank");
		await this.view.navigate(url);
	}

	see(text: string): Promise<void> {
		return this.until(`document.body.innerText.includes(${JSON.stringify(text)})`, `“${text}”`);
	}

	/** Clicks the button or link of this name, in the open dialog if there is one. */
	async click(name: string): Promise<void> {
		const mark = String(++this.#marks);
		await this.until(
			`(() => {
				const scope = document.querySelector("dialog[open]") ?? document;
				const found = [...scope.querySelectorAll("button, a, [role=radio]")].find(element => !element.disabled && element.checkVisibility() && element.textContent.trim() === ${JSON.stringify(name)});
				found?.setAttribute("data-test", "${mark}");
				return Boolean(found);
			})()`,
			`a button or link “${name}”`,
		);
		await this.view.click(`[data-test="${mark}"]`);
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
}

describe.skipIf(!chrome)("the console in a browser", () => {
	let mesh: Mesh;
	let browser: Browser;
	let link: () => Promise<string>;

	beforeAll(async () => {
		mesh = await Mesh.start();
		// The browser's cookie and the pages go by the real time.
		mesh.time = Date.now();
		link = async () => (await mesh.admin({ cmd: "console", name: "alice" })).message ?? "";
		browser = await Browser.open();
		await browser.load(await link());
		await browser.see("Needs attention");
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
	});

	test("opens from the one-time link, takes it out of the address, and does not send it twice", async () => {
		const used = await link();
		await browser.load(used);
		await browser.see("Needs attention");
		await browser.until(`!location.href.includes("link=")`, "the token leaving the address");
		// The same link again, as a reload or a restored tab would.
		await browser.load(used);
		await browser.see("Needs attention");
		const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
		expect(db.query("SELECT count(*) AS n FROM audit WHERE action = 'session.open' AND result = 'refused'").get()).toEqual({ n: 0 });
		db.close();
	}, 20_000);

	test("a team, a project, people and why they have access, a machine removed, a key made and revoked, all in the audit log", async () => {
		for (const name of ["bob", "carol"]) {
			await browser.go("#/people");
			await browser.click("Add a person");
			await browser.fill("Name", name);
			await browser.click("Add person");
			await browser.closed();
			await browser.see("On no project");
		}

		await browser.go("#/projects");
		await browser.click("New project");
		await browser.fill("Name", "web-app");
		await browser.fill("Repositories", "github.com/acme/web-app");
		await browser.click("Create project");
		await browser.see("github.com/acme/web-app");
		await browser.click("Add a person");
		await browser.choose("Person", "bob");
		await browser.click("Add to project");
		await browser.closed();
		await browser.see("Added directly");

		await browser.go("#/teams");
		await browser.click("New team");
		await browser.fill("Name", "platform");
		await browser.click("Create team");
		await browser.see("Nobody is on this team");
		await browser.click("Add a person");
		await browser.choose("Person", "carol");
		await browser.click("Add to team");
		await browser.closed();
		await browser.click("Give a project");
		await browser.choose("Project", "web-app");
		await browser.click("Give project");
		await browser.closed();

		await browser.go("#/people");
		await browser.click("carol");
		await browser.see("Team platform");

		// Taking access away says who loses what before it does it.
		await browser.go("#/people");
		await browser.click("bob");
		await browser.click("Remove direct access to web-app");
		await browser.see("bob loses web-app.");
		await browser.click("Remove direct access");
		await browser.closed();
		await browser.see("On no project");

		const laptop = await mesh.device("carol");
		await mesh.open(laptop, { projects: ["web-app"] });
		await browser.go("#/machines");
		await browser.see("1 conversation");
		await browser.click("Remove laptop");
		await browser.see("carol's machine laptop".replace("c", "C"));
		await browser.click("Remove machine");
		await browser.closed();
		await browser.see("No machine has joined yet");

		await browser.go("#/keys");
		await browser.click("New key");
		await browser.fill("Name", "ci reports");
		await browser.focus("See people");
		await browser.view.press("Space");
		await browser.click("Make key");
		await browser.see("It is shown only this once");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] .secret code").textContent`)).toStartWith("ompm_sk_");
		await browser.click("I have copied it");
		await browser.closed();
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes("ompm_sk_")`)).toBe(false);
		await browser.click("Revoke ci reports");
		await browser.click("Revoke key");
		await browser.closed();
		await browser.see("No key works at the moment");

		await browser.go("#/audit");
		for (const said of ["Added a person", "Created a project", "Put on a project", "Created a team", "Put on a team", "Gave a team a project", "Took off a project", "A machine joined", "Removed a machine", "Made a service key", "Revoked a key"]) {
			await browser.see(said);
		}
		expect(browser.errors).toEqual([]);
	}, 40_000);

	test("works by keyboard: the dialog takes focus and gives it back, the theme follows the arrow keys", async () => {
		await browser.go("#/teams");
		await browser.see("platform");
		await browser.view.evaluate(`[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "New team").focus()`);
		await browser.view.press("Enter");
		await browser.until(`document.activeElement.closest("dialog[open]") !== null && document.activeElement.tagName === "INPUT"`, "focus in the dialog's field");
		await browser.view.press("Escape");
		await browser.closed();
		await browser.until(`document.activeElement.textContent.trim() === "New team"`, "focus back on the button");

		await browser.view.evaluate(`document.querySelector("[role=radio][aria-checked=true]").focus()`);
		await browser.view.press("ArrowRight");
		await browser.until(`document.documentElement.dataset.theme === "light" && document.activeElement.textContent === "Light"`, "the light theme");
		await browser.view.press("ArrowRight");
		await browser.until(`document.documentElement.dataset.theme === "dark"`, "the dark theme");
		await browser.view.press("Home");
		await browser.until(`document.documentElement.dataset.theme === undefined`, "following the system again");
		expect(browser.errors).toEqual([]);
	}, 20_000);

	test("no page is wider than a phone", async () => {
		await browser.view.resize(390, 844);
		const pages = ["overview", "people", "teams", "projects", "machines", "deliveries", "audit", "keys", "health", "settings", "me"];
		const wide: string[] = [];
		for (const page of pages) {
			await browser.go(`#/${page}`);
			await browser.until(`document.querySelector("main h1") !== null && !document.querySelector(".skeleton")`, `the ${page} page`);
			if (await browser.view.evaluate<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth")) wide.push(page);
		}
		expect(wide).toEqual([]);
		expect(browser.errors).toEqual([]);
	}, 30_000);
});
