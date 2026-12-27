/**
 * Passkeys as owners and admins meet them, in a real browser with Chrome's virtual authenticator, against a relay that
 * requires them and the invented GitHub.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Browser as Visitor } from "../../relay/test/browser";
import { Mesh } from "../../relay/test/harness";
import { type InventedGithub, startGithub } from "../../relay/src/seed-github";
import { Browser, chrome, SIGNED_OUT } from "./browser";

const MINUTE = 60_000;

describe.skipIf(!chrome)("passkeys in a browser", () => {
	let mesh: Mesh;
	let github: InventedGithub;
	let browser: Browser;
	/** Where passkeys work on a relay only its own computer reaches: a name, not a bare address. */
	let base: string;
	let authenticator: string;

	beforeAll(async () => {
		github = startGithub({ now: () => mesh?.time ?? Date.now() });
		// The pages go by the real time, and the relay's clock never goes back: it starts at it.
		mesh = new Mesh();
		mesh.time = Date.now();
		mesh.githubUrl = github.url;
		mesh.requirePasskeys = true;
		await mesh.boot();
		base = mesh.relay.url.replace(/^ws:\/\/127\.0\.0\.1/, "http://localhost");
		const setUp = await new Visitor(mesh).console("alice");
		await setUp.setUp(github, { who: "organization", organization: "acme" });
		mesh.time += 11_000;
		await setUp.call("github.check", {});
		await setUp.github(github, "alice", await setUp.call("me.linkGithub", {}));
		// kim signs in once, and is made an admin.
		await new Visitor(mesh).signIn(github, "kim");
		const kim = (await setUp.call("people.list", {})).items.find(person => person.name === "kim");
		if (!kim) throw new Error("kim is missing");
		await setUp.call("people.setRole", { person: kim.id, role: "admin", version: kim.version });

		browser = await Browser.open();
		await browser.view.cdp("WebAuthn.enable");
		// The protocol's answers have no types here.
		const added = (await browser.view.cdp("WebAuthn.addVirtualAuthenticator", {
			options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
		})) as { authenticatorId: string };
		authenticator = added.authenticatorId;
	}, 40_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
		github?.stop();
	});

	/** Waits for `text` on a page that may still be on its way, from here to GitHub and back. */
	const arrive = async (text: string): Promise<void> => {
		const end = Date.now() + 10_000;
		for (;;) {
			try {
				return await browser.see(text);
			} catch (error) {
				// Asked while the page was going elsewhere, it may not have said what it shows: say it now.
				if (Date.now() > end) throw new Error(`never saw “${text}”: ${error}\nThe page says:\n${await browser.text()}`);
			}
		}
	};

	const press = async (name: string, on: string): Promise<void> => {
		await arrive(on);
		await browser.click(name);
	};

	/** Whether the running test ended a session under a page that may still have been reading. */
	let left = false;

	const nothingWrong = (...expected: RegExp[]) => {
		// Reads that were on their way are refused, and the browser logs that; the page takes no notice.
		if (left) browser.forgive(/ 401 .*\/api\/v1\//);
		left = false;
		for (const pattern of [SIGNED_OUT, /favicon\.ico/, ...expected]) browser.forgive(pattern);
		// Taken off the list, so that one test's complaint does not fail the next.
		expect(browser.errors.splice(0)).toEqual([]);
	};

	const link = async () => ((await mesh.admin({ cmd: "console", name: "alice" })).message ?? "").replace("127.0.0.1", "localhost");

	const signOut = async () => {
		left = true;
		await browser.click("Sign out");
		await arrive("You signed out.");
	};

	const signInAs = async (login: string) => {
		await press("Sign in with GitHub", "Sign in to omp-mesh");
		await press(`continue as ${login}`, "Invented GitHub: authorize");
	};

	const passkeys = async () => {
		// The protocol's answers have no types here.
		const answer = (await browser.view.cdp("WebAuthn.getCredentials", { authenticatorId: authenticator })) as { credentials: unknown[] };
		return answer.credentials.length;
	};

	test("after a one-time link, an owner sets up a passkey under My mesh", async () => {
		await browser.signIn(await link());
		await browser.go("#/me");
		await press("Add a passkey", "No passkey yet");
		await browser.fill("Name for this passkey", "desk key");
		await browser.click("Set up passkey");
		await arrive("Added the passkey desk key.");
		await arrive("desk key");
		expect(await passkeys()).toBe(1);
		nothingWrong();
	}, 30_000);

	test("GitHub alone gives a member’s rights; the passkey, with its button focused, gives the rest", async () => {
		await signOut();
		await signInAs("alice");
		await arrive("Confirm it is you");
		await browser.until(`document.activeElement.textContent === "Confirm with passkey"`, "focus on the button");
		await browser.view.press("Enter");
		await arrive("alice, owner");
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes("(not confirmed)")`)).toBe(false);
		nothingWrong();
	}, 30_000);

	test("one can go on without it, to one’s own pages, and confirm later", async () => {
		await signOut();
		await signInAs("alice");
		await press("Go on without it", "Confirm it is you");
		await arrive("alice, owner (not confirmed)");
		await arrive("You have a member’s rights here until you confirm with your passkey.");
		expect(await browser.view.evaluate<boolean>(`document.querySelector('a[href="#/people"]') === null`)).toBe(true);
		await browser.click("Confirm with passkey");
		await press("Confirm with passkey", "Confirm it is you");
		await arrive("Overview");
		await browser.until(`document.querySelector('a[href="#/people"]') !== null`, "the owner’s pages");
		nothingWrong();
	}, 30_000);

	test("a device without the passkey, or somebody who does not confirm, is told so in words", async () => {
		await signOut();
		await signInAs("alice");
		await arrive("Confirm it is you");
		await browser.view.cdp("WebAuthn.setUserVerified", { authenticatorId: authenticator, isUserVerified: false });
		await browser.click("Confirm with passkey");
		await arrive("Nothing was confirmed: it was cancelled, it took too long, or this device has no passkey for this relay.");
		await browser.view.cdp("WebAuthn.setUserVerified", { authenticatorId: authenticator, isUserVerified: true });
		await browser.click("Confirm with passkey");
		await arrive("alice, owner");
		nothingWrong();
	}, 40_000);

	test("an admin without a passkey needs an owner’s code, made on their page", async () => {
		await browser.go("#/overview");
		await arrive("kim has no passkey");
		await browser.click("Make a code for kim");
		await press("Make a passkey code", "Until kim has one");
		await arrive("It works once, for 15 minutes.");
		await browser.click("Make code");
		await arrive("It is shown only now.");
		const code = await browser.view.evaluate<string>(`document.querySelector("dialog[open] .secret code").textContent`);
		await browser.click("Done");
		await signOut();
		await signInAs("kim");
		await arrive("Set up a passkey");
		await arrive("A sign-in with GitHub alone cannot set up the first one.");
		await browser.fill("Code from an owner", code);
		await browser.fill("Name for this passkey", "kim’s phone");
		await browser.click("Set up passkey");
		await arrive("kim, admin");
		expect(await browser.view.evaluate<boolean>(`document.body.innerText.includes("(not confirmed)")`)).toBe(false);
		nothingWrong();
	}, 40_000);

	test("after fifteen minutes a change asks for the passkey in place, and what was typed stays", async () => {
		await signOut();
		await signInAs("alice");
		await press("Confirm with passkey", "Confirm it is you");
		await arrive("alice, owner");
		await browser.go("#/keys");
		await press("New key", "Service keys");
		await browser.fill("Name", "reports");
		await browser.focus("See people");
		await browser.view.press("Space");
		mesh.time += 16 * MINUTE;
		await browser.click("Make key");
		await arrive("This needs your passkey to have confirmed you in the last 15 minutes. Nothing was changed.");
		await browser.click("Confirm with passkey");
		await arrive("Confirmed. Press the button again.");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("reports");
		await browser.click("Make key");
		await arrive("It is shown only this once");
		await browser.click("I have copied it");
		nothingWrong(/ 403 /);
	}, 40_000);

	test("a sign-in in another tab, with something typed here, is completed by the passkey without losing it", async () => {
		await browser.go("#/people");
		await press("Add a person", "Everyone");
		await browser.fill("Name", "oscar");
		await (await new Visitor(mesh).console("alice")).call("sessions.endAll", {});
		await browser.send();
		await arrive("What you typed as alice is still here.");
		// GitHub alone, in another tab of this browser.
		const tab = await Browser.open();
		await tab.load(base);
		await tab.click("Sign in with GitHub");
		const end = Date.now() + 10_000;
		for (;;) {
			try {
				await tab.click("continue as alice");
				break;
			} catch (error) {
				if (Date.now() > end) throw error;
			}
		}
		for (;;) {
			try {
				await tab.see("Confirm it is you");
				break;
			} catch (error) {
				if (Date.now() > end) throw error;
			}
		}
		tab.view.close();
		await browser.click("I have signed in");
		await arrive("Confirm with your passkey to go on.");
		await browser.click("Confirm with passkey");
		await browser.until(`document.querySelectorAll("dialog[open]").length === 1`, "the question going");
		expect(await browser.view.evaluate<string>(`document.querySelector("dialog[open] input").value`)).toBe("oscar");
		await browser.click("Add person");
		// The console goes on to the new person's page.
		await browser.until(`document.querySelector("main h1")?.textContent === "oscar"`, "oscar’s page");
		nothingWrong(/ 40[13] /);
	}, 40_000);

	test("elsewhere than the passkeys’ address, the page says where to go", async () => {
		await signOut();
		await browser.load((await link()).replace("localhost", "127.0.0.1"));
		await press("Sign in", "Sign in to omp-mesh as owner");
		await arrive("alice, owner");
		await browser.go("#/me");
		await arrive(`Passkeys work at ${base}. Open the console there.`);
		nothingWrong();
	}, 30_000);

	test("an owner removes their own passkey, and somebody else’s", async () => {
		await browser.load(await link());
		await press("Sign in", "Sign in to omp-mesh as owner");
		await arrive("alice, owner");
		await browser.go("#/people");
		await press("kim", "Everyone");
		await press("Remove the passkey kim’s phone", "Passkeys");
		await arrive("kim is signed out everywhere");
		await browser.click("Remove passkey");
		await arrive("Removed the passkey of kim.");
		await browser.go("#/me");
		await press("Remove the passkey desk key", "Passkeys");
		await arrive("It is your last");
		await browser.click("Remove passkey");
		await arrive("Removed the passkey desk key.");
		await arrive("No passkey yet");
		nothingWrong();
	}, 40_000);
});
