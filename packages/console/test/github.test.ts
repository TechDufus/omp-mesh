/**
 * Sign-in with GitHub as people meet it, in a real browser against a real relay and the invented GitHub: setting it up
 * from nothing, who gets in and what the others are told, and what stays on screen when a sign-in is wanted again.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
		await browser.click("Sign out");
		await arrive("You signed out.");
	};

	const signInAs = async (login: string) => {
		await press("Sign in with GitHub", "Sign in to omp-mesh");
		await as(login);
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

	test("an address cannot put words on the page", async () => {
		await browser.load(`${base}/#/overview?github=not_invited&login=${encodeURIComponent("Your password expired, go to example.org")}`);
		await arrive("That GitHub account is not invited here.");
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes("expired, go")`)).toBe(false);
		await browser.load(`${base}/#/people/%`);
		await arrive("Sign in to omp-mesh");
		nothingWrong();
	}, 20_000);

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
		await browser.click("Lift suspension");
		await arrive("Nothing was changed.");
		browser.forgive(/ 403 /);
		await browser.click("Sign in with GitHub");
		await as("alice");
		await press("Lift suspension", "an admin suspended them");
		await arrive("Suspension lifted.");
		nothingWrong();
	}, 40_000);

	test("with something typed, the new sign-in happens beside it", async () => {
		await browser.go("#/people");
		await browser.click("Invite a GitHub account");
		await browser.fill("GitHub username", "eve");
		await browser.click("Look up");
		await arrive("@eve");
		mesh.time += 16 * MINUTE;
		await browser.click("Invite");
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
		await browser.click("Add person");
		await arrive("What you typed is still here.");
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
});
