/**
 * Sign-in with GitHub as people meet it, in a real browser against a real relay and the invented GitHub: setting it up
 * from nothing, who gets in and what the others are told, and what stays on screen when a sign-in is wanted again.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GITHUB_OUTCOMES } from "@omp-mesh/api";
import { Browser as Visitor } from "../../relay/test/browser";
import { Mesh } from "../../relay/test/harness";
import { type InventedGithub, startGithub } from "../../relay/src/seed-github";
import { Browser, chrome, SIGNED_OUT } from "./browser";

const MINUTE = 60_000;
/** The signed-out page's own look at a session that is not there, and pages of the invented GitHub without an icon. */
const EXPECTED = [SIGNED_OUT, /favicon\.ico/];

describe.skipIf(!chrome)("sign-in with GitHub in a browser", () => {
	let mesh: Mesh;
	let github: InventedGithub;
	let browser: Browser;
	let base: string;

	beforeAll(async () => {
		github = startGithub({ now: () => mesh?.time ?? Date.now() });
		// The pages go by the real time, and the relay's clock never goes back: it starts at it.
		mesh = new Mesh();
		mesh.time = Date.now();
		mesh.githubUrl = github.url;
		await mesh.boot();
		await mesh.admin({ cmd: "project-add", name: "web-app", remotes: ["https://github.com/acme/web-app"], hidden: false });
		base = mesh.relay.url.replace(/^ws/, "http");
		browser = await Browser.open();
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
		github?.stop();
	});

	const link = async () => (await mesh.admin({ cmd: "console", name: "alice" })).message ?? "";

	/** Waits for `text` on a page that may still be on its way, from here to GitHub and back. */
	const arrive = async (text: string): Promise<void> => {
		const end = Date.now() + 10_000;
		for (;;) {
			try {
				return await browser.see(text);
			} catch (error) {
				if (Date.now() > end) throw error;
			}
		}
	};

	/** Clicks on a page that may still be on its way. */
	const press = async (name: string, on: string): Promise<void> => {
		await arrive(on);
		await browser.click(name);
	};

	/** At GitHub, as whom. */
	const as = (login: string) => press(`continue as ${login}`, "Invented GitHub: authorize");

	const signOut = async () => {
		// A read still on its way when the session ends is refused, which would be logged.
		await browser.until(`!document.querySelector(".skeleton")`, "the page being read");
		await browser.click("Sign out");
		await arrive("You signed out.");
	};

	const signInAs = async (login: string) => {
		await press("Sign in with GitHub", "Sign in to omp-mesh");
		await as(login);
	};

	/** Where the buttons are that can be pressed in the dialog in front, from the left. */
	const places = () =>
		browser.view.evaluate<Record<string, number>>(`Object.fromEntries(
			[...[...document.querySelectorAll("dialog[open]")].at(-1).querySelectorAll(".dialog-foot button")]
				.filter(button => button.checkVisibility({ visibilityProperty: true }))
				.map(button => [button.textContent.trim(), button.getBoundingClientRect().left])
		)`);

	/**
	 * `open` brings up a dialog that asks the relay how one signs in here, and the answer is held back. What can be pressed
	 * by then has to be in the same place afterwards, or a quick press opens GitHub instead.
	 */
	const staysPut = async (open: () => Promise<void>): Promise<void> => {
		await browser.view.evaluate(`(real => {
			const { promise, resolve } = Promise.withResolvers();
			window.answer = () => ((window.fetch = real), resolve());
			window.fetch = async (url, init) => (String(url).endsWith("/api/v1/session") && (await promise), real(url, init));
		})(window.fetch.bind(window))`);
		await open();
		const before = await places();
		await browser.view.evaluate("window.answer()");
		await arrive("Sign in with GitHub");
		expect(await places()).toEqual(expect.objectContaining(before));
	};

	const nothingWrong = () => {
		for (const pattern of EXPECTED) browser.forgive(pattern);
		expect(browser.errors).toEqual([]);
	};

	test("signed out before set-up, the page says so and how to set it up", async () => {
		await browser.load(base);
		await arrive("Sign-in is not set up yet");
		expect(await browser.view.evaluate<number>(`document.querySelectorAll(".door ol li").length`)).toBe(3);
		nothingWrong();
	}, 20_000);

	test("an owner sets it up from the browser, installs it and tests it", async () => {
		await browser.signIn(await link());
		await press("Set it up", "Sign-in with GitHub is not set up");
		await arrive("Who may sign in?");
		await browser.view.evaluate(`[...document.querySelectorAll("label.check")].find(label => label.textContent.startsWith("Both")).querySelector("input").click()`);
		await browser.fill("Organization on GitHub", "acme");
		await browser.click("Set up on GitHub");
		await arrive("Create your GitHub app");
		// In the console's own look: its style sheet is let through by this page's stricter policy.
		expect(await browser.view.evaluate<string>(`getComputedStyle(document.querySelector("main")).display + " " + (getComputedStyle(document.querySelector("main")).borderRadius !== "0px")`)).toBe("flex true");
		await press("Continue to GitHub", "Continue to GitHub");
		await press("Create GitHub App", "Invented GitHub: create GitHub App");
		// The relay asks GitHub about an installation at most every ten seconds; a person takes longer to install.
		await arrive("Install the app on acme");
		mesh.time += 10_000;
		await press("Install on acme", "Install the app on acme");
		await press("Install on acme", "Invented GitHub: install");
		await press("Test it", "The app is installed");
		await as("alice");
		await arrive("Your GitHub account is linked.");
		nothingWrong();
	}, 40_000);

	test("the signed-out page is one focused button, and Enter signs a linked owner in", async () => {
		await signOut();
		await arrive("For members of acme and people who were invited.");
		await browser.until(`document.activeElement.textContent === "Sign in with GitHub"`, "focus on the button");
		await browser.view.press("Enter");
		await as("alice");
		await arrive("alice, owner");
		nothingWrong();
	}, 30_000);

	test("a new member of the organization gets a person of their own, with their account and browser shown", async () => {
		await signOut();
		await signInAs("kim");
		await arrive("Where you are signed in");
		await arrive("@kim");
		await arrive("This one");
		nothingWrong();
	}, 30_000);

	test("a username that is not the name here is shown beside it, and GitHub’s number on the person’s page", async () => {
		github.rename("kim", "kimberly");
		await new Visitor(mesh).signIn(github, "kimberly");
		await signOut();
		await signInAs("alice");
		await arrive("alice, owner");
		await browser.go("#/people");
		await arrive("kim @kimberly");
		await browser.click("kim");
		await arrive("GitHub’s number for it");
		await arrive(String(github.user("kimberly").id));
		github.rename("kimberly", "kim");
		await new Visitor(mesh).signIn(github, "kim");
		nothingWrong();
	}, 40_000);

	test("somebody outside, somebody suspended and somebody who cancels are each told why and what to do", async () => {
		await signOut();
		await signInAs("mallory");
		await arrive("@mallory is not invited here. Ask whoever runs this relay to invite @mallory");
		expect(await browser.view.evaluate<string>("location.hash")).not.toContain("github=");

		const owner = await new Visitor(mesh).console("alice");
		const kim = (await owner.call("people.list", {})).items.find(person => person.name === "kim");
		if (!kim) throw new Error("kim is missing");
		await owner.call("people.suspend", { person: kim.id, version: kim.version });
		await signInAs("kim");
		await arrive("suspended");
		await arrive("Sign in to omp-mesh");

		await press("Sign in with GitHub", "Sign in to omp-mesh");
		await press("Cancel", "Invented GitHub: authorize");
		await arrive("It was cancelled on GitHub");
		nothingWrong();
	}, 40_000);

	test("an address cannot make the console claim that something happened", async () => {
		for (const outcome of GITHUB_OUTCOMES) {
			await browser.load(`${base}/#/overview?github=${outcome}&login=mallory`);
			await arrive("Sign in with GitHub");
			const said = await browser.view.evaluate<string>(`document.querySelector("main").innerText`);
			expect([outcome, said.includes("mallory"), await browser.view.evaluate<boolean>(`document.querySelector(".banner") !== null`)]).toEqual([outcome, false, false]);
		}
		await browser.load(`${base}/#/people/%`);
		await arrive("Sign in to omp-mesh");
		nothingWrong();
	}, 30_000);

	test("an owner invites one account, sees it open, and it gets in", async () => {
		// A name as somebody hostile might choose it: turned around, and very long.
		github.user("mallory").name = `\u202Egpj.exe ${"m".repeat(200)}`;
		await signInAs("alice");
		await arrive("alice, owner");
		await browser.go("#/people");
		await browser.click("Invite a GitHub account");
		await browser.fill("GitHub username", "mallory");
		await browser.click("Look up");
		await arrive("@mallory");
		// The button that was pressed was disabled meanwhile; the focus is still in the dialog.
		expect(await browser.view.evaluate<boolean>(`document.querySelector("dialog[open]").contains(document.activeElement)`)).toBe(true);
		const name = await browser.view.evaluate<string>(`document.querySelector("dialog[open] .found > bdi").textContent`);
		expect([name.includes("\u202E"), name.length]).toEqual([false, 40]);
		await browser.click("web-app");
		await browser.click("Invite");
		await arrive("The link by itself grants nothing.");
		await browser.click("Done");
		await arrive("Open invitations");
		await signOut();
		await signInAs("mallory");
		await arrive("web-app");
		await arrive("@mallory");
		nothingWrong();
	}, 40_000);

	test("after fifteen minutes a change asks for a sign-in, which comes back to the same page", async () => {
		await signOut();
		await signInAs("alice");
		await arrive("alice, owner");
		const owner = await new Visitor(mesh).console("alice");
		const kim = (await owner.call("people.list", {})).items.find(person => person.name === "kim");
		await browser.go(`#/people/${kim?.id}`);
		await arrive("an admin suspended them");
		mesh.time += 16 * MINUTE;
		// Giving access back is asked about first.
		await browser.click("Lift suspension");
		await arrive("kim can sign in again, as a member.");
		await browser.click("Let them back in");
		await arrive("Nothing was changed.");
		browser.forgive(/ 403 /);
		// Nothing was typed, so GitHub is visited from this tab.
		await browser.click("Sign in with GitHub");
		await as("alice");
		await press("Lift suspension", "an admin suspended them");
		await browser.click("Let them back in");
		await arrive("Lifted the suspension of kim.");
		nothingWrong();
	}, 40_000);

	test("with something typed, the new sign-in happens beside it", async () => {
		await browser.go("#/people");
		await browser.click("Invite a GitHub account");
		await browser.fill("GitHub username", "eve");
		await browser.click("Look up");
		await arrive("@eve");
		mesh.time += 16 * MINUTE;
		await staysPut(async () => {
			await browser.click("Invite");
			await arrive("Giving more access than before needs a sign-in");
		});
		await arrive("GitHub opens in a new tab, so that what you typed stays here.");
		browser.forgive(/ 403 /);
		await browser.click("Not now");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("eve");
		await browser.click("Cancel");
		nothingWrong();
	}, 30_000);

	test("a session that ends in the middle of a form keeps what was typed until somebody signs in again", async () => {
		await browser.click("Add a person");
		await browser.fill("Name", "oscar");
		const elsewhere = await new Visitor(mesh).console("alice");
		await elsewhere.call("sessions.endAll", {});
		await elsewhere.call("me.endOtherSessions", {});
		await staysPut(async () => {
			await browser.send();
			await arrive("What you typed as alice is still here.");
		});
		await browser.click("I have signed in");
		await arrive("You are not signed in yet.");
		// Signing in in another tab of this browser.
		const tab = await Browser.open();
		await tab.signIn(await link());
		tab.view.close();
		await browser.click("I have signed in");
		await browser.until(`document.querySelectorAll("dialog[open]").length === 1`, "the question going");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("oscar");
		await browser.click("Add person");
		await arrive("oscar");
		browser.forgive(/ 401 /);
		nothingWrong();
	}, 40_000);

	test("when the relay does not say how one signs in, what was typed can still be left", async () => {
		await browser.go("#/people");
		await browser.click("Add a person");
		await browser.fill("Name", "peggy");
		await (await new Visitor(mesh).console("alice")).call("me.endOtherSessions", {});
		await browser.view.evaluate(`(real => {
			window.fetch = async (url, init) => {
				if (String(url).endsWith("/api/v1/session")) throw new TypeError("no answer");
				return real(url, init);
			};
		})(window.fetch.bind(window))`);
		await browser.send();
		await browser.click("Leave without it");
		await arrive("The relay could not be reached.");
		// A page loaded anew asks for real again.
		await browser.load(base);
		await browser.signIn(await link());
		browser.forgive(/ 401 /);
		nothingWrong();
	}, 30_000);

	/** The tab the console opened, once its address has `part`. */
	const newTab = async (part: string): Promise<string> => {
		const end = Date.now() + 10_000;
		for (;;) {
			const { targetInfos } = (await browser.view.cdp("Target.getTargets")) as { targetInfos: { targetId: string; type: string; url: string; openerId?: string }[] };
			const tab = targetInfos.find(target => target.type === "page" && target.openerId !== undefined && target.url.includes(part));
			if (tab) return tab.targetId;
			if (Date.now() > end) throw new Error(`no new tab came to ${part}: ${targetInfos.map(target => target.url).join(", ")}`);
			await browser.view.evaluate("new Promise(resolve => setTimeout(resolve, 10))");
		}
	};

	/** Clicks the link of this name in that tab, once it is there. */
	const clickInTab = async (targetId: string, name: string): Promise<void> => {
		const { sessionId } = (await browser.view.cdp("Target.attachToTarget", { targetId, flatten: false })) as { sessionId: string };
		const expression = `new Promise(resolve => {
			const look = () => {
				const found = [...document.querySelectorAll("a")].find(link => link.textContent === ${JSON.stringify(name)});
				// Frames are not drawn for a tab that is not in front; timers run.
				if (!found) return setTimeout(look, 20);
				found.click();
				resolve();
			};
			look();
		})`;
		await browser.view.cdp("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression } }) });
	};

	/** Sets a date field, which is typed in the order of the machine's locale. */
	const setDate = (date: string) =>
		browser.view.evaluate(`(field => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(date)});
			field.dispatchEvent(new Event("input", { bubbles: true }));
		})(document.querySelector("dialog[open] input[type=date]"))`);

	const personPage = async (name: string) => {
		const owner = await new Visitor(mesh).console("alice");
		const found = (await owner.call("people.list", {})).items.find(person => person.name === name);
		await browser.go(`#/people/${found?.id}`);
		await arrive(`History of ${name}`.slice(0, 0) + "Recent history");
		await browser.until(`document.querySelector("main h1").textContent === ${JSON.stringify(name)}`, `the page of ${name}`);
	};

	test("the new sign-in in a new tab comes back there, and this tab goes on with what was typed", async () => {
		await browser.go("#/people");
		await browser.click("Invite a GitHub account");
		await browser.fill("GitHub username", "eve");
		await browser.click("Look up");
		await arrive("@eve");
		mesh.time += 16 * MINUTE;
		await browser.click("Invite");
		await arrive("GitHub opens in a new tab");
		browser.forgive(/ 403 /);
		await browser.click("Sign in with GitHub");
		// The new tab comes to the front, and the helpers here wait for frames of the console's.
		await browser.view.cdp("Page.bringToFront");
		await arrive("Sign in in the new tab.");
		const tab = await newTab("/login/oauth/authorize");
		await clickInTab(tab, "continue as alice");
		await newTab("#/people");
		// Coming back to this tab, the question of signing in answers itself.
		await browser.view.cdp("Target.activateTarget", { targetId: tab });
		await browser.view.cdp("Page.bringToFront");
		await browser.until(`document.querySelectorAll("dialog[open]").length === 1`, "the question going");
		await browser.view.cdp("Target.closeTarget", { targetId: tab });
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("eve");
		await browser.click("Invite");
		await arrive("The link by itself grants nothing.");
		await browser.click("Done");
		nothingWrong();
	}, 40_000);

	test("an owner unlinks and links an account, and moves an invitation's end", async () => {
		await personPage("kim");
		await browser.click("Unlink");
		await arrive("kim is signed out");
		await browser.click("Unlink");
		await arrive("No GitHub account is linked");
		await browser.click("Link a GitHub account");
		await browser.fill("GitHub username", "kim");
		await browser.click("Look up");
		await arrive("@kim");
		await browser.click("Link");
		await arrive("Linked @kim to kim.");
		await browser.closed();

		await personPage("mallory");
		await arrive("No end date.");
		await browser.click("Change end date");
		await setDate("2099-01-31");
		await browser.click("Save");
		await arrive("Ends Sat, 31 Jan 2099.");
		await browser.click("Change end date");
		await setDate("");
		await browser.click("Save");
		await arrive("No end date.");
		nothingWrong();
	}, 40_000);

	test("browsers are signed out one at a time, all the others, and everybody's", async () => {
		await new Visitor(mesh).console("alice");
		await browser.go("#/me");
		await arrive("Where you are signed in");
		const rows = `document.querySelectorAll("table[aria-label='Browsers you are signed in with'] tbody tr").length`;
		const before = await browser.view.evaluate<number>(rows);
		await browser.view.evaluate(`[...document.querySelectorAll("table button")].find(button => button.textContent.startsWith("Sign out ")).click()`);
		await arrive("That browser is signed out at once.");
		await browser.click("Sign out");
		await browser.until(`${rows} === ${before - 1}`, "one browser fewer");
		await browser.click("Sign out all the others");
		await arrive("Every browser but this one");
		await browser.click("Sign out");
		await browser.until(`${rows} === 1`, "only this browser");
		await new Visitor(mesh).console("alice");
		await browser.go("#/settings");
		// The card above arrives later and pushes the button down.
		await arrive("Test it");
		await browser.click("Sign everybody out");
		await arrive("of every person");
		await browser.click("Sign everybody out");
		await arrive("Signed out 1 browser.");
		nothingWrong();
	}, 40_000);

	test("people held back by the comparison are suspended only when the owner says so", async () => {
		const gone = ["carol", "dave", "erin", "grace"];
		for (const login of [...gone, "heidi"]) await new Visitor(mesh).signIn(github, login);
		for (const login of gone) github.setMember("acme", login, undefined);
		await browser.go("#/settings");
		await browser.click("Check now");
		await arrive("Check the organization, then confirm");
		const states = async () => {
			const owner = await new Visitor(mesh).console("alice");
			return (await owner.call("people.list", {})).items.filter(person => gone.includes(person.name)).map(person => person.state);
		};
		expect(await states()).toEqual(["active", "active", "active", "active"]);
		expect(await browser.view.evaluate<number>(`document.body.innerText.split("not members any more").length - 1`)).toBe(1);
		await browser.click("Suspend them");
		await arrive("Each comes back by themselves");
		// One more is held back while the question is open: nobody is suspended unnamed, so it is asked again.
		github.setMember("acme", "heidi", undefined);
		await (await new Visitor(mesh).console("alice")).call("github.check", {});
		await browser.click("Suspend");
		await arrive("This changed while the dialog was open, and nothing was done.");
		await arrive("carol, dave, erin, grace and heidi are suspended.");
		expect(await states()).toEqual(["active", "active", "active", "active"]);
		await browser.click("Suspend");
		await browser.until(`!document.body.innerText.includes("then confirm")`, "the warning leaving");
		expect(await states()).toEqual(["suspended", "suspended", "suspended", "suspended"]);
		// The only owner is held back whatever is pressed, and the page does not say otherwise.
		github.setMember("acme", "alice", undefined);
		await browser.click("Check now");
		await arrive("alice: not members any more");
		await browser.click("Suspend them");
		await arrive("Each comes back by themselves");
		await browser.click("Suspend");
		await browser.closed();
		await browser.until(`document.querySelector(".toast")?.textContent.includes("is the only owner")`, "why nothing was suspended");
		github.setMember("acme", "alice", "active");
		await browser.click("Check now");
		await browser.until(`!document.body.innerText.includes("Suspend them")`, "the owner no longer held back");
		await personPage("dave");
		await arrive("GitHub says they are not in the organization");
		await arrive("No longer a member");
		nothingWrong();
	}, 40_000);

	test("who may sign in changes only when nobody would be shut out", async () => {
		const change = async (to: string) => {
			await browser.click("Change who may sign in");
			await browser.view.evaluate(`[...document.querySelectorAll("dialog[open] label.check")].find(label => label.textContent.startsWith(${JSON.stringify(to)})).querySelector("input").click()`);
			await browser.click("Change");
		};
		await browser.go("#/settings");
		await change("Members of an organization");
		await arrive("would lose their only way in");
		await browser.click("Cancel");

		const owner = await new Visitor(mesh).console("alice");
		const mallory = (await owner.call("people.list", {})).items.find(person => person.name === "mallory");
		if (!mallory) throw new Error("mallory is missing");
		await owner.call("people.remove", { person: mallory.id, version: mallory.version });
		await browser.go("#/people");
		await arrive("Open invitations");
		await browser.click("Withdraw the invitation of eve");
		await arrive("can no longer sign in with this invitation");
		await browser.click("Withdraw");
		await arrive("Withdrew the invitation of eve.");

		await browser.go("#/settings");
		await change("Members of an organization");
		await browser.until(`document.querySelector(".facts dd").textContent === "Members of an organization"`, "the new choice");
		// The refusal above is the point; the browser logs it in its own time.
		browser.forgive(/ 409 /);
		nothingWrong();
	}, 40_000);

	test("sign-in is turned off, and an app that exists already is entered by hand", async () => {
		await browser.go("#/settings");
		await browser.click("Turn off");
		await arrive("the app’s secrets are forgotten");
		await browser.click("Turn off");
		await arrive("Who may sign in?");

		const owner = await new Visitor(mesh).console("alice");
		const { callbacks } = await owner.call("github.get", {});
		const app = github.createApp({ owner: { login: "acme", id: 9001, type: "Organization" }, public: true, members: true, callbacks });
		github.install(app, "acme");
		await browser.view.evaluate(`[...document.querySelectorAll("label.check")].find(label => label.textContent.startsWith("Members of an organization")).querySelector("input").click()`);
		await browser.fill("Organization on GitHub", "acme");
		await browser.click("Use an app that exists already");
		await browser.fill("Client ID", app.client_id);
		await browser.fill("Client secret", "not-the-secret");
		await browser.fill("Private key", "not a key");
		await browser.click("Use this app");
		await browser.until(`document.querySelector("form [role=alert]") !== null`, "why the app was refused, announced");
		const replace = (label: string, text: string) =>
			browser.focus(label).then(() => browser.view.evaluate(`document.activeElement.select()`)).then(() => browser.view.type(text));
		await replace("Client secret", app.client_secret);
		await replace("Private key", app.private_key);
		await browser.click("Use this app");
		await arrive("Sign-in with GitHub is on.");
		await arrive("Last compared");
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(app.client_secret)})`)).toBe(false);
		await signOut();
		await signInAs("alice");
		await arrive("alice, owner");
		browser.forgive(/ 4\d\d .*\/api\/v1\/github$/);
		nothingWrong();
	}, 40_000);
});
