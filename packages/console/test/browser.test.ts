/**
 * The main things an owner does on the console, in a real browser against a real relay: by the same clicks and keys a
 * person uses, with nothing on the console's error log at the end.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Mesh } from "../../relay/test/harness";
import { Browser, chrome, inAnotherProfile, SIGNED_OUT } from "./browser";

describe.skipIf(!chrome)("the console in a browser", () => {
	let mesh: Mesh;
	let browser: Browser;
	let link: () => Promise<string>;

	async function accessibleControl(role: string, name: string) {
		const { nodes } = (await browser.view.cdp("Accessibility.getFullAXTree")) as {
			nodes: { role?: { value: string }; name?: { value: string }; description?: { value: string }; ignored: boolean }[];
		};
		return nodes.find(node => !node.ignored && node.role?.value === role && node.name?.value === name);
	}

	/** A relay whose clock starts at `time`. The pages go by the real time, and the relay's clock never goes back. */
	const relayAt = async (time: number) => {
		const started = new Mesh();
		started.time = time;
		await started.boot();
		return started;
	};

	beforeAll(async () => {
		mesh = await relayAt(Date.now());
		link = async () => (await mesh.admin({ cmd: "console", name: "alice" })).message ?? "";
		browser = await Browser.open();
		await browser.signIn(await link());
		await browser.see("Needs attention");
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
	});

	/** What the relay holds of links and of attempts to sign in with one. */
	const signIns = () => {
		const db = new Database(join(mesh.dir, "relay.db"), { readonly: true });
		const count = (sql: string) => db.query<{ n: number }, []>(sql).get()?.n ?? 0;
		const found = {
			links: count("SELECT count(*) AS n FROM owner_links"),
			done: count("SELECT count(*) AS n FROM audit WHERE action = 'session.open' AND result != 'refused'"),
			refused: count("SELECT count(*) AS n FROM audit WHERE action = 'session.open' AND result = 'refused'"),
		};
		db.close();
		return found;
	};

	const signOut = async () => {
		await browser.click("Sign out");
		await browser.see("You signed out.");
	};

	test("opening a link uses nothing up, in whatever browser; the button signs in, once", async () => {
		await signOut();
		const before = signIns();
		const made = await link();
		await browser.load(made);
		await browser.see("Sign in to omp-mesh as owner");
		await browser.until(`!location.href.includes("link=")`, "the token leaving the address");
		// Again here, as a second document would, and in a browser that shares nothing with this one.
		await browser.load(made);
		await browser.see("Sign in to omp-mesh as owner");
		expect(await inAnotherProfile(made, "Sign in to omp-mesh as owner")).toContain("works once");
		expect(signIns()).toEqual({ ...before, links: before.links + 1 });
		expect(await browser.view.evaluate<string>("JSON.stringify(localStorage)")).not.toContain(made.split("=")[1].slice(0, 8));

		// Two clicks before the page can draw anything in between.
		await browser.view.evaluate(`(button => (button.click(), button.click()))(document.querySelector("main button"))`);
		await browser.see("Needs attention");
		expect(signIns()).toEqual({ ...before, done: before.done + 1 });
		browser.forgive(SIGNED_OUT);
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("the button has the focus, so Enter signs in", async () => {
		await signOut();
		await browser.load(await link());
		await browser.until(`document.activeElement.textContent === "Sign in"`, "focus on the button");
		await browser.view.press("Enter");
		await browser.see("Needs attention");
		browser.forgive(SIGNED_OUT);
		expect(browser.errors).toEqual([]);
	}, 20_000);

	test("a link that is too old says so, with the command for a new one", async () => {
		await signOut();
		await browser.load(await link());
		await browser.see("Sign in to omp-mesh as owner");
		mesh.time += 61_000;
		await browser.click("Sign in");
		await browser.see("is older than a minute");
		await browser.see("omp-mesh-relay console");
		// The refusal is the point, and nobody being signed in before and after it.
		browser.forgive(SIGNED_OUT);
		browser.forgive(/ 401 .*\/api\/v1\/session$/);
		expect(browser.errors).toEqual([]);
		await browser.signIn(await link());
	}, 20_000);

	test("a fresh sign-in drops a new link unused; an older one is offered to renew it", async () => {
		const fresh = await link();
		const before = signIns();
		await browser.load(fresh);
		await browser.see("Needs attention");
		expect(signIns()).toEqual(before);

		// A relay of its own, on which the sign-in is sixteen minutes old.
		const earlier = await relayAt(Date.now() - 16 * 60_000);
		try {
			const linkThere = async () => (await earlier.admin({ cmd: "console", name: "alice" })).message ?? "";
			// Cookies do not tell ports apart, so the one of the other relay goes first.
			await browser.view.cdp("Network.clearBrowserCookies");
			await browser.signIn(await linkThere());
			earlier.time = Date.now();
			await browser.load(await linkThere());
			await browser.see("You are signed in as alice");
			await browser.click("Sign in");
			await browser.see("Needs attention");
			const until = await browser.view.evaluate<number>(`fetch("/api/v1/me").then(answer => answer.json()).then(me => me.fresh_until)`);
			expect(until).toBeGreaterThan(Date.now() + 14 * 60_000);
			// Its pages ask by themselves, so they are left before it stops.
			await browser.view.navigate("about:blank");
		} finally {
			await earlier.stop();
		}
		expect(browser.errors).toEqual([]);
		await browser.view.cdp("Network.clearBrowserCookies");
		await browser.signIn(await link());
	}, 30_000);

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
		await browser.see("Take away: web-app");
		expect(await accessibleControl("button", "Take away: web-app")).toBeDefined();
		await browser.click("Take away: web-app");
		await browser.see("Take web-app away from team platform?");
		await browser.view.press("Escape");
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
		await browser.focus("Days it lasts");
		await browser.view.evaluate(`document.activeElement.select()`);
		await browser.view.type("7");
		await browser.focus("See people");
		expect((await accessibleControl("checkbox", "See people"))?.description?.value).toBe("people:read");
		await browser.view.press("Space");
		await browser.click("Make key");
		await browser.see("It is shown only this once");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] .secret code").textContent`)).toStartWith("ompm_sk_");
		await browser.click("I have copied it");
		await browser.closed();
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes("ompm_sk_")`)).toBe(false);
		await browser.click("New secret for ci reports");
		await browser.see("The key lives for another 7 days, as long as it was made for");
		await browser.view.press("Escape");
		await browser.closed();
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

	test("works by keyboard: the dialog takes focus and gives it back, the theme button goes round", async () => {
		await browser.go("#/teams");
		await browser.see("platform");
		await browser.view.evaluate(`[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "New team").focus()`);
		await browser.view.press("Enter");
		await browser.until(`document.activeElement.closest("dialog[open]") !== null && document.activeElement.tagName === "INPUT"`, "focus in the dialog's field");
		await browser.view.press("Escape");
		await browser.closed();
		await browser.until(`document.activeElement.textContent.trim() === "New team"`, "focus back on the button");

		await browser.view.evaluate(`document.querySelector('button[aria-label^="System theme"]').focus()`);
		await browser.view.press("Enter");
		await browser.until(`document.documentElement.dataset.theme === "light" && document.activeElement.ariaLabel.startsWith("Light theme")`, "the light theme");
		await browser.view.press("Enter");
		await browser.until(`document.documentElement.dataset.theme === "dark" && document.activeElement.ariaLabel.startsWith("Dark theme")`, "the dark theme");
		await browser.view.press("Enter");
		await browser.until(`document.documentElement.dataset.theme === undefined`, "following the system again");
		expect(browser.errors).toEqual([]);
	}, 20_000);

	test("single keys jump to pages and choose the period, not while typing or in a dialog, and stay off once switched off", async () => {
		const press = async (...keys: string[]) => {
			for (const key of keys) await browser.view.press(key);
		};
		const hash = () => browser.view.evaluate<string>("location.hash");
		await browser.go("#/teams");
		await browser.see("platform");
		await press("g", "o");
		await browser.see("The last 30 days");
		expect(await hash()).toBe("#/overview");
		await press("3");
		await browser.see("The last 90 days");
		await press("2");
		await browser.see("The last 30 days");

		await browser.go("#/people");
		await browser.focus("Find by name");
		await press("g", "o", "3");
		expect(await hash()).toBe("#/people");
		expect(await browser.view.evaluate<string>(`document.querySelector('[aria-label="Period"] [aria-checked="true"]').textContent`)).toBe("30 days");

		await browser.go("#/teams");
		await browser.click("New team");
		await browser.until(`document.querySelector("dialog[open]") !== null`, "the dialog");
		await browser.view.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(button => button.textContent.trim() === "Cancel").focus()`);
		await press("g", "o");
		expect(await hash()).toBe("#/teams");
		await press("Escape");
		await browser.closed();

		await browser.click("Keyboard shortcuts");
		await browser.until(`!document.querySelector(".app > .sidebar kbd")`, "the hints leaving");
		await press("g", "o");
		expect(await hash()).toBe("#/teams");
		// Another document of the same browser remembers it.
		await browser.view.reload();
		await browser.see("platform");
		await press("g", "m");
		expect(await hash()).toBe("#/teams");
		await browser.click("Keyboard shortcuts");
		await browser.until(`document.querySelector(".app > .sidebar kbd") !== null`, "the hints again");
		await press("g", "m");
		await browser.see("Counts from the mesh");
		expect(await hash()).toBe("#/metrics");
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("no page is wider than a phone", async () => {
		await browser.view.resize(390, 844);
		const pages = ["overview", "metrics", "people", "teams", "projects", "machines", "deliveries", "audit", "keys", "health", "settings", "me"];
		const wide: string[] = [];
		for (const page of pages) {
			await browser.go(`#/${page}`);
			await browser.until(`document.querySelector("main h1") !== null && !document.querySelector(".skeleton")`, `the ${page} page`);
			if (await browser.view.evaluate<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth")) wide.push(page);
		}
		expect(wide).toEqual([]);
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("a proxy's answer for a restarting relay, or one of an unexpected shape, leaves the page standing", async () => {
		await browser.go("#/teams");
		await browser.see("platform");
		const answerWith = (body: string, status: number) =>
			browser.view.evaluate(`(real => {
				window.realFetch ??= real;
				window.fetch = (url, init) => String(url).includes("/teams") ? Promise.resolve(new Response(${JSON.stringify(body)}, { status: ${status} })) : window.realFetch(url, init);
			})(window.fetch.bind(window))`);
		await answerWith("Bad Gateway", 502);
		await browser.go("#/people");
		await browser.go("#/teams");
		await browser.see("The relay could not be reached.");
		await answerWith("{}", 200);
		await browser.go("#/people");
		await browser.go("#/teams");
		await browser.see("could not be shown");
		// The rest of the page stands.
		await browser.see("New team");
		await browser.view.evaluate("window.fetch = window.realFetch");
		await browser.go("#/people");
		await browser.see("Everyone");
		// The broken answer is the point: what it broke is logged, and nothing else may be.
		browser.forgive(/TypeError|above error|occurred in|error boundary/i);
		expect(browser.errors).toEqual([]);
	}, 30_000);
});
