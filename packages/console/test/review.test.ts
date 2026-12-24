/**
 * What a review of the console found, each as somebody would meet it: a dialog overtaken by another admin, a tab that
 * outlives its session or whose session became somebody else's, traces after signing out, and answers that are wrong.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Browser as Visitor } from "../../relay/test/browser";
import { Mesh } from "../../relay/test/harness";
import { Browser, chrome, SIGNED_OUT } from "./browser";

describe.skipIf(!chrome)("the console under other people's hands", () => {
	let mesh: Mesh;
	let browser: Browser;
	let base: string;
	/** A second session of alice's, which works beside the browser. */
	let beside: Visitor;

	beforeAll(async () => {
		mesh = new Mesh();
		mesh.time = Date.now();
		await mesh.boot();
		base = mesh.relay.url.replace(/^ws/, "http");
		await mesh.admin({ cmd: "project-add", name: "web-app", remotes: ["https://github.com/acme/web-app"], hidden: false });
		browser = await Browser.open();
		await browser.signIn(await link());
		beside = await new Visitor(mesh).console("alice");
		for (const name of ["dave", "erin"]) await beside.call("people.create", { id: crypto.randomUUID(), name });
		// A second owner, for whom the command line makes links too.
		const bob = await beside.call("people.create", { id: crypto.randomUUID(), name: "bob" });
		await beside.call("people.setRole", { person: bob.id, role: "owner", version: bob.version });
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
	});

	const link = async (name = "alice") => (await mesh.admin({ cmd: "console", name })).message ?? "";
	const personId = async (name: string) => (await beside.call("people.list", {})).items.find(person => person.name === name)?.id ?? "";

	/** Waits for what the page's own reading brings, which is up to ten seconds apart. */
	const eventually = async (text: string): Promise<void> => {
		const end = Date.now() + 15_000;
		for (;;) {
			try {
				return await browser.see(text);
			} catch (error) {
				if (Date.now() > end) throw error;
			}
		}
	};

	/** Nothing is on the error log but what a test is about. */
	const nothingWrong = (...expected: RegExp[]) => {
		for (const pattern of [SIGNED_OUT, /favicon\.ico/, ...expected]) browser.forgive(pattern);
		// Taken off the list, so that one test's complaint does not fail the next.
		expect(browser.errors.splice(0)).toEqual([]);
	};

	/** Puts another session's cookie in the browser, as signing in as somebody else in another tab does. */
	const become = async (visitor: Visitor) => {
		for (const [name, value] of visitor.cookies) await browser.view.cdp("Network.setCookie", { url: base, name, value });
	};

	/**
	 * Signs the browser in as somebody else and presses the button at once, before the page's own reading notices.
	 */
	const becomeAndPress = async (visitor: Visitor, name: string) => {
		await become(visitor);
		await browser.view.evaluate(`[...document.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(name)})?.click()`);
	};

	test("a question keeps what was asked when another admin changes the thing under it", async () => {
		const project = (await beside.call("projects.list", {})).items[0];
		await browser.go(`#/projects/${project.id}`);
		await browser.click("Show only to its people");
		await browser.see("Show web-app only to its people?");
		await beside.call("projects.update", { project: project.id, version: project.version, hidden: true });
		// The page reads the project again, and the question stays the one that was asked.
		await eventually("Only the people on it can see that it exists.");
		await browser.see("Show web-app only to its people?");
		await browser.click("Show only to its people");
		await browser.see("Its visibility was everyone, now only its people.");
		expect(await browser.view.evaluate<boolean>(`document.querySelector("dialog[open] button[type=submit]").disabled`)).toBe(true);
		await browser.click("Cancel");
		expect((await beside.call("projects.get", { project: project.id })).hidden).toBe(true);
		nothingWrong(/ 412 /);
	}, 40_000);

	test("removing somebody who was given more meanwhile is asked again", async () => {
		const erin = await personId("erin");
		await browser.go(`#/people/${erin}`);
		await browser.click("Remove");
		await browser.see("erin is on no project.");
		const project = (await beside.call("projects.list", {})).items[0];
		await beside.call("projects.addPerson", { project: project.id, person: erin });
		const now = await beside.call("people.get", { person: erin });
		await beside.call("people.setRole", { person: erin, role: "admin", version: now.version });
		await browser.click("Remove person");
		await browser.see("This changed while the dialog was open, and nothing was done.");
		await browser.see("erin loses web-app.");
		await browser.see("erin is an admin now, and stops being one.");
		expect((await beside.call("people.get", { person: erin })).state).toBe("active");
		await browser.click("Remove person");
		await browser.see("Removed erin.");
		expect((await beside.call("people.get", { person: erin })).state).toBe("removed");
		nothingWrong(/ 412 /);
	}, 30_000);

	test("giving access back is asked about too", async () => {
		const dave = await personId("dave");
		const found = await beside.call("people.get", { person: dave });
		await beside.call("people.suspend", { person: dave, version: found.version });
		await browser.go(`#/people/${dave}`);
		await browser.click("Lift suspension");
		await browser.see("dave can sign in again, as a member.");
		expect((await beside.call("people.get", { person: dave })).state).toBe("suspended");
		await browser.click("Cancel");
		await browser.go(`#/people/${await personId("erin")}`);
		await browser.click("Restore erin");
		await browser.see("erin is back as an admin, with no project and no machine.");
		await browser.click("Cancel");
		await browser.go("#/settings");
		await browser.click("A new project is visible only to the people on itWhoever creates a project can still choose otherwise. This changes no project that already exists.");
		await browser.see("Show new projects to everyone?");
		await browser.click("Cancel");
		expect((await beside.call("settings.get", {})).new_projects_hidden).toBe(true);
		nothingWrong();
	}, 30_000);

	test("a tab that shows one person does nothing as another", async () => {
		const bob = await new Visitor(mesh).console("bob");
		await browser.go("#/me");
		await browser.see("Signed in as alice");
		await browser.see("Connect a machine");
		await becomeAndPress(bob, "Connect a machine");
		await browser.see("bob is signed in here now.");
		await browser.see("Signed in as bob");
		expect(await browser.view.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
		expect((await beside.call("audit.list", { action: "me.createCode" })).items.filter(entry => entry.result === "ok")).toEqual([]);

		// With something typed, it stays until the person says what to do.
		await become(beside);
		await browser.view.reload();
		await browser.see("alice, owner");
		await browser.go("#/people");
		await browser.click("Add a person");
		await browser.fill("Name", "frank");
		await becomeAndPress(bob, "Add person");
		await browser.see("What you typed as alice is still here.");
		await browser.see("bob is signed in here now.");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("frank");
		expect(await personId("frank")).toBe("");
		await browser.click("Go on as bob");
		await browser.see("bob, owner");
		expect(await browser.view.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
		await become(beside);
		await browser.view.reload();
		await browser.see("alice, owner");
		nothingWrong(/ 409 /);
	}, 40_000);

	test("the audit log says what did it, whatever it is called, and links the person", async () => {
		await browser.go("#/audit");
		await browser.see("The command line");
		const alice = await personId("alice");
		expect(await browser.view.evaluate<boolean>(`[...document.querySelectorAll("table a")].some(a => a.textContent === "alice" && a.getAttribute("href") === "#/people/${alice}")`)).toBe(true);
		nothingWrong();
	}, 20_000);

	test("older entries are read one page at a time, and signing out stays possible", async () => {
		for (let i = 0; i < 230; i++) await beside.call("teams.create", { id: crypto.randomUUID(), name: `team-${i}` });
		await browser.view.reload();
		await browser.go("#/audit");
		const rows = `document.querySelectorAll("table[aria-label='Audit log'] tbody tr").length`;
		await browser.until(`${rows} === 100`, "a first page");
		await browser.view.evaluate(`(real => {
			window.reads = 0;
			window.fetch = (url, init) => (String(url).includes("/audit?") && window.reads++, real(url, init));
		})(window.fetch.bind(window))`);
		await browser.click("Show older entries");
		await browser.until(`${rows} === 200`, "a second page");
		await browser.click("Show older entries");
		await browser.until(`${rows} > 200`, "a third page");
		expect(await browser.view.evaluate<number>("window.reads")).toBe(2);
		await browser.click("Sign out");
		await browser.see("You signed out.");
		nothingWrong();
	}, 40_000);

	test("signing out leaves nothing behind: not the title, not another tab, not the last message", async () => {
		await browser.signIn(await link());
		const other = await Browser.open();
		await other.load(`${base}/#/audit`);
		await other.see("The command line");
		await browser.view.cdp("Page.bringToFront");
		await browser.go("#/people");
		await browser.click("Add a person");
		await browser.fill("Name", "gina");
		await browser.click("Add person");
		await browser.see("Added gina.");
		await browser.click("Sign out");
		await browser.see("You signed out.");
		expect(await browser.view.evaluate<string>("document.title")).toBe("Sign in · omp-mesh");
		// The other tab is behind: frames are not drawn there, so it is asked by timer.
		const told = await other.view.evaluate<boolean>(`new Promise(resolve => {
			const end = performance.now() + 5000;
			const look = () => document.querySelector(".door") ? resolve(true) : performance.now() > end ? resolve(false) : setTimeout(look, 20);
			look();
		})`);
		expect(told).toBe(true);
		other.view.close();
		await browser.signIn(await link());
		expect(await browser.view.evaluate<string>(`document.querySelector(".toast-host").textContent`)).toBe("");
		// Gina's page may still have been reading when the session ended.
		nothingWrong(/ 401 .*\/api\/v1\/people\/[^/]+\/(passkeys|metrics\?days=30)$/);
	}, 40_000);

	test("going back to a page the browser kept shows nothing of a session that is over", async () => {
		beside = await new Visitor(mesh).console("alice");
		await browser.go("#/people");
		await browser.see("Everyone");
		await browser.view.navigate(`${base}/healthz`);
		await beside.call("me.endOtherSessions", {});
		await browser.view.evaluate("history.back()");
		await eventually("Sign-in is not set up yet");
		nothingWrong();
	}, 30_000);

	test("an answer that is not the relay's does not look like being signed out", async () => {
		await browser.signIn(await link());
		for (const [body, status] of [
			['{"code":"internal","detail":"stopping"}', 500],
			["null", 200],
		] as const) {
			const { identifier } = (await browser.view.cdp("Page.addScriptToEvaluateOnNewDocument", {
				source: `(real => {
					let left = 1;
					window.fetch = (url, init) => String(url).endsWith("/api/v1/me") && left-- > 0 ? Promise.resolve(new Response(${JSON.stringify(body)}, { status: ${status} })) : real(url, init);
				})(window.fetch.bind(window))`,
			})) as { identifier: string };
			await browser.load(base);
			await browser.see("The relay is not answering");
			await browser.view.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
			await browser.click("Try again");
			await browser.see("alice, owner");
		}
		nothingWrong();
	}, 30_000);

	test("one refusal while the session holds does not sign anybody out", async () => {
		await browser.go("#/overview");
		await browser.view.evaluate(`(real => {
			window.refused = 0;
			window.fetch = (url, init) =>
				String(url).endsWith("/api/v1/teams") && window.refused++ === 0
					? Promise.resolve(new Response('{"code":"unauthorized","detail":"sign in"}', { status: 401 }))
					: real(url, init);
		})(window.fetch.bind(window))`);
		await browser.go("#/teams");
		await browser.until("window.refused === 1", "the refused read");
		await browser.go("#/people");
		await browser.see("Everyone");
		expect(await browser.view.evaluate<boolean>(`document.querySelector(".door") === null`)).toBe(true);
		nothingWrong();
	}, 20_000);

	/** Opens the page with the answers to `held` kept back until `window.release()`, and waits for the rest of it. */
	const openWithout = async (held: string, page: string): Promise<void> => {
		await browser.go("#/people");
		await browser.see("Everyone");
		await browser.view.evaluate(`(real => {
			const { promise, resolve } = Promise.withResolvers();
			let asked = false, others = 0, last = 0;
			window.fetch = async (url, init) => {
				if (String(url).includes(${JSON.stringify(held)})) return (asked = true), await promise, real(url, init);
				others++;
				return real(url, init).finally(() => (others--, (last = performance.now())));
			};
			window.release = () => ((window.fetch = real), resolve());
			window.restIsThere = () => asked && others === 0 && performance.now() - last > 100;
			// A card slides in as it appears: places are read once that is over.
			window.place = async each => {
				await Promise.all(document.getAnimations().filter(a => a.animationName === "rise").map(a => a.finished.catch(() => {})));
				return each.getBoundingClientRect().top + scrollY;
			};
		})(window.fetch.bind(window))`);
		await browser.go(page);
		await browser.until("window.restIsThere()", `the rest of ${page}`);
	};

	/** What can be pressed while the answers to `held` are late, which is returned, is in the same place once they are there. */
	const staysPut = async (page: string, held: string): Promise<string[]> => {
		await openWithout(held, page);
		const before = await browser.view.evaluate<string[]>(`(async () => {
			window.before = [];
			for (const each of document.querySelectorAll("main :is(a, button, input)")) {
				if (each.checkVisibility({ visibilityProperty: true })) window.before.push({ each, name: each.textContent.trim() || each.labels?.[0]?.textContent, at: await window.place(each) });
			}
			return window.before.map(({ name }) => name);
		})()`);
		await browser.view.evaluate("window.release()");
		await browser.until(`!document.querySelector(".skeleton")`, `what was late on ${page}`);
		const moved = await browser.view.evaluate<string[]>(`(async () => {
			const moved = [];
			for (const { each, name, at } of window.before) {
				const now = await window.place(each);
				if (each.isConnected && now !== at) moved.push(name + ": " + at + " to " + now);
			}
			return moved;
		})()`);
		expect(moved).toEqual([]);
		nothingWrong();
		return before;
	};

	test("what needs attention stays where it is when the numbers arrive", async () => {
		expect(await staysPut("#/overview", "/metrics")).toContain("Make one");
	}, 20_000);

	test("what can be pressed on the page of a person, a project and a team stays where it is when the numbers arrive", async () => {
		const project = (await beside.call("projects.list", {})).items[0].id;
		const team = await beside.call("teams.create", { id: crypto.randomUUID(), name: "platform" });
		expect(await staysPut(`#/people/${await personId("erin")}`, "/metrics")).toContain("All of it in the audit log");
		expect(await staysPut(`#/projects/${project}`, "/metrics")).toContain("Add a person");
		expect(await staysPut(`#/teams/${team.id}`, "/metrics")).toContain("Add a person");
	}, 40_000);

	test.each([
		["#/settings", "/api/v1/github", "Sign everybody out"],
		["#/settings", "/api/v1/settings", "Sign everybody out"],
		["#/settings", "/api/v1/health", "Sign everybody out"],
		["#/me", "/api/v1/me/deliveries", "Sign out all the others"],
		["#/me", "/api/v1/me/passkeys", "Sign out all the others"],
	])("nothing on %s moves when the answer to %s is late", async (page, held, last) => {
		await staysPut(page, held);
		await browser.see(last);
	}, 20_000);

	test("a dialog does not wait for the parts of the page behind it", async () => {
		await openWithout("/api/v1/me/deliveries", "#/me");
		await browser.click("Connect a machine");
		await browser.see("Your join code");
		await browser.view.evaluate("window.release()");
		await browser.click("Done");
		await browser.closed();
		nothingWrong();
	}, 20_000);

	test("Health says when the proxy in front is refused requests", async () => {
		await browser.go("#/overview");
		await browser.view.evaluate(`(real => {
			window.fetch = async (url, init) => {
				const answer = await real(url, init);
				if (!String(url).endsWith("/api/v1/health")) return answer;
				return Response.json({ ...(await answer.json()), proxy: { refused: 3, at: Date.now(), problem: "no X-Forwarded-For" } });
			};
		})(window.fetch.bind(window))`);
		await browser.go("#/health");
		await browser.see("3 requests were refused since the relay started.");
		await browser.see("no X-Forwarded-For");
		await browser.go("#/overview");
		await browser.see("The proxy in front of the relay does not pass requests on as it must");
		nothingWrong();
	}, 20_000);
});
