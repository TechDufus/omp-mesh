/**
 * The numbers in a real browser against a real relay: an admin finds what a team spends and takes it along, the page and
 * the export say the same, a member sees their own numbers and nobody else's, and with sums of groups only no page shows
 * a person's numbers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Mesh, type Peer } from "../../relay/test/harness";
import { Browser, chrome } from "./browser";

/** One batch of one conversation, as the plugin would send it. */
async function used(mesh: Mesh, peer: Peer, spent: { prompts: number; models: [model: string, microusd: number, calls: number, unpriced?: number][] }): Promise<void> {
	peer.write({
		t: "usage",
		instance: peer.instance,
		seq: 1,
		age_s: 1,
		projects: ["web-app"],
		omp: "19.8.9",
		plugin: "0.2.0",
		system: "linux",
		prompts: spent.prompts,
		runs: 2,
		run_s: 120,
		started: 0,
		joined: 0,
		secrets: 0,
		gated: 0,
		tools: [{ kind: "read", n: 3 }],
		agents: [{ kind: "scout", n: 1 }],
		models: spent.models.map(([model, microusd, calls, unpriced = 0]) => ({ model, caused: false, calls, input: 100 * calls, output: 10 * calls, cache_read: 0, cache_write: 0, cost_microusd: microusd, unpriced })),
	});
	await peer.sync();
	mesh.advance(1000);
	await peer.next("usage_ok");
}

/** A table on the page, by its name, as rows of cell texts; only what is in the first line of each cell. */
const TABLE = (label: string) => `[...document.querySelectorAll('table[aria-label="${label}"] tbody tr')].map(row => [...row.cells].map(cell => cell.firstChild?.textContent ?? ""))`;

/** A CSV file the page links to, fetched as the page would download it, as one object per line. */
async function exported(browser: Browser, what: string): Promise<Record<string, string>[]> {
	const href = await browser.view.evaluate<string>(
		`[...document.querySelectorAll("a[download]")].find(link => link.textContent.trim() === ${JSON.stringify(`Export CSV of ${what}`)}).getAttribute("href")`,
	);
	const text = await browser.view.evaluate<string>(`fetch(${JSON.stringify(href)}).then(answer => answer.text())`);
	const [head, ...lines] = text.trim().split(/\r?\n/);
	const names = head.split(",");
	return lines.map(line => Object.fromEntries(line.split(",").map((value, i) => [names[i], value])));
}

const dollars = (microusd: number) => `$${(microusd / 1_000_000).toFixed(2)}`;

describe.skipIf(!chrome)("the numbers in a browser", () => {
	let mesh: Mesh;
	let browser: Browser;
	const ids = new Map<string, string>();

	const signIn = async (name: string) => {
		// A link opened by somebody who is in already is left unused, so whoever was here before goes first.
		await browser.view.cdp("Network.clearBrowserCookies");
		await browser.signIn((await mesh.admin({ cmd: "console", name })).message ?? "");
	};

	beforeAll(async () => {
		mesh = await Mesh.start();
		mesh.time = Date.now();
		await mesh.admin({ cmd: "project-add", name: "web-app", remotes: ["https://github.com/acme/web-app"], hidden: false });
		for (const name of ["bob", "carol", "dave"]) await mesh.admin({ cmd: "member-add", name, projects: ["web-app"] });
		// Sums of groups are shown only from five people on.
		await mesh.admin({ cmd: "member-add", name: "erin", projects: [] });
		await mesh.admin({ cmd: "team-add", name: "platform", members: ["bob", "carol"], projects: [] });
		browser = await Browser.open();
		await signIn("alice");

		const spend = [
			["bob", { prompts: 7, models: [["anthropic/claude-opus-4-5", 4_500_000, 6], ["openai/gpt-5.2", 300_000, 4]] }],
			["carol", { prompts: 3, models: [["anthropic/claude-opus-4-5", 500_000, 2], ["other", 0, 5, 5]] }],
			// Not on the team, and the dearest of all: a team's numbers must leave it out.
			["dave", { prompts: 1, models: [["openai/gpt-5.2-pro", 9_000_000, 1]] }],
		] as const;
		for (const [name, spent] of spend) {
			const peer = await mesh.open(await mesh.device(name), { projects: ["web-app"] });
			expect(peer.welcome.usage).toBe("people");
			await used(mesh, peer, { prompts: spent.prompts, models: spent.models.map(model => [...model]) });
		}
		const people = await browser.view.evaluate<{ id: string; name: string }[]>(`fetch("/api/v1/people").then(answer => answer.json()).then(body => body.items)`);
		for (const person of people) ids.set(person.name, person.id);
	}, 30_000);

	afterAll(async () => {
		browser?.view.close();
		await mesh?.stop();
	});

	test("an admin finds the most expensive model of a team and exports it, and the export says what the page says", async () => {
		await browser.go("#/metrics");
		await browser.see("Metrics");
		await browser.choose("Numbers for", "platform");
		await browser.see("Metrics for platform");
		await browser.see("Most expensive model");
		await browser.until(`document.querySelector('table[aria-label="Models"]') !== null`, "the models");
		const rows = await browser.view.evaluate<string[][]>(TABLE("Models"));
		expect(rows.map(row => row[0])).toEqual(["anthropic/claude-opus-4-5", "openai/gpt-5.2", "Other models"]);
		expect(rows.map(row => row[1])).toEqual(["$5.00", "$0.30", "Unknown"]);
		await browser.see("5 calls without a price");

		const csv = await exported(browser, "models");
		const totals = new Map<string, { cost: number; calls: number }>();
		for (const line of csv) {
			const sum = totals.get(line.model) ?? { cost: 0, calls: 0 };
			sum.cost += Number(line.cost_microusd);
			sum.calls += Number(line.calls);
			totals.set(line.model, sum);
		}
		const top = [...totals].toSorted((a, b) => b[1].cost - a[1].cost)[0];
		expect(top[0]).toBe(rows[0][0]);
		expect(dollars(top[1].cost)).toBe(rows[0][1]);
		// Calls are the fourth column of the table.
		expect([...totals.values()].map(sum => String(sum.calls)).toSorted()).toEqual(rows.map(row => row[3]).toSorted());
		expect(totals.has("openai/gpt-5.2-pro")).toBe(false);

		// The members, one by one, without whoever is not on the team.
		const members = await browser.view.evaluate<string[][]>(TABLE("Members of platform"));
		expect(members.map(row => [row[0], row[1]])).toEqual([["bob", "$4.80"], ["carol", "$0.50"]]);
		// And the charted days are there as a table for whoever cannot see the bars.
		await browser.click("Show as a table of estimated cost per day");
		await browser.until(`document.querySelector('table[aria-label="Estimated cost per day"]')?.innerText.includes("$5.30")`, "the day's cost in the table");
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("the stacked chart of models shows the numbers its table has, as amounts and as shares", async () => {
		await browser.go("#/metrics?of=relay&days=7");
		await browser.see("Models per day");
		const chart = `document.querySelector('figure[aria-label="Estimated cost by model per day"]')`;
		await browser.click("Show as a table of estimated cost by model per day");
		for (const [mode, expected] of [
			["Amount", ["$9.00", "$5.00", "$0.30", "$14.30"]],
			["Share", ["63%", "35%", "2%"]],
		] as const) {
			await browser.click(mode);
			await browser.until(`${chart}.querySelector("tbody").innerText.includes("${expected[0]}")`, `${mode} in the table`);
			const table = await browser.view.evaluate<{ models: string[]; values: string[]; day: number }>(`(() => {
				const table = ${chart}.querySelector("table");
				const rows = [...table.tBodies[0].rows];
				const day = rows.findIndex(row => row.cells[1].textContent !== "Not recorded" && row.cells[1].textContent !== "$0.00");
				return { models: [...table.tHead.rows[0].cells].slice(1).map(cell => cell.textContent), values: [...rows[day].cells].slice(1).map(cell => cell.textContent), day };
			})()`);
			expect(table.values).toEqual([...expected]);
			// The unpriced model is not drawn as a cost of nothing.
			expect(table.models.slice(0, 3)).toEqual(["openai/gpt-5.2-pro", "anthropic/claude-opus-4-5", "openai/gpt-5.2"]);

			// Point at that day's bar, as a mouse would, and read what the chart says of it.
			const [x, y] = await browser.view.evaluate<[number, number]>(`(() => {
				const area = ${chart}.querySelector('svg rect[fill="transparent"]');
				area.scrollIntoView({ block: "center" });
				const box = area.getBoundingClientRect();
				return [box.x + box.width * (${table.day} + 0.5) / 7, box.y + box.height / 2];
			})()`);
			await browser.view.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
			await browser.until(`${chart}.querySelector(".chart-tooltip") !== null`, "the tooltip");
			const said = await browser.view.evaluate<[string, string][]>(`[...${chart}.querySelectorAll(".chart-tooltip-row")].map(row => [row.children[1].textContent, row.children[2].textContent])`);
			// The tooltip lists a stack from the top down, the table from the bottom up.
			expect(said.filter(([name]) => name !== "Total").toReversed()).toEqual(table.models.slice(0, 3).map((model, i) => [model, table.values[i]]));
			// And the bars stand as high as those numbers say: nine dollars to five.
			const heights = await browser.view.evaluate<number[]>(`[...${chart}.querySelectorAll("svg .chart-bar")].map(bar => bar.getBoundingClientRect().height)`);
			expect((heights[0] + 1) / (heights[1] + 1)).toBeCloseTo(9 / 5, 1);
			await browser.view.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
		}
		expect(browser.errors).toEqual([]);
	}, 30_000);

	test("a person's page has their numbers, the same as in the export of every day", async () => {
		await browser.go(`#/metrics?of=person:${ids.get("bob")}&days=7`);
		await browser.see("Metrics for bob");
		await browser.click("Show every number");
		await browser.until(`document.querySelector('table[aria-label="Every number"]') !== null`, "every number");
		const prompts = await browser.view.evaluate<string>(`[...document.querySelectorAll('table[aria-label="Every number"] tbody tr')].find(row => row.cells[0].textContent.startsWith("Prompts received")).cells[1].textContent`);
		expect(prompts).toBe("7");
		const days = await exported(browser, "every number per day");
		expect(days.reduce((sum, day) => sum + Number(day.prompts), 0)).toBe(7);
		expect(days.reduce((sum, day) => sum + Number(day.cost_microusd), 0)).toBe(4_800_000);

		await browser.go(`#/people/${ids.get("bob")}`);
		await browser.see("Estimated cost");
		await browser.see("$4.80");
		expect(browser.errors).toEqual([]);
	}, 20_000);

	test("by keyboard: the period follows the arrow keys and a table sorts from its header", async () => {
		await browser.go("#/metrics?of=relay&days=30");
		await browser.until(`document.querySelector('table[aria-label="People"]') !== null`, "the people");
		await browser.view.evaluate(`document.querySelector('[aria-label="Period"] [aria-checked="true"]').focus()`);
		await browser.view.press("ArrowRight");
		// Checked only once the page has drawn the new period, after which the old tables are gone.
		await browser.until(`location.hash.includes("days=90") && document.activeElement.getAttribute("aria-checked") === "true" && document.activeElement.textContent === "90 days"`, "90 days");
		await browser.until(`document.querySelector('table[aria-label="People"] tbody tr') !== null`, "the people again");
		await browser.view.evaluate(`[...document.querySelectorAll('table[aria-label="People"] th button')].find(button => button.textContent === "Person").focus()`);
		await browser.view.press("Enter");
		await browser.until(`document.querySelector('table[aria-label="People"] th[aria-sort="ascending"]')?.textContent === "Person"`, "sorted by name");
		const names = await browser.view.evaluate<string[][]>(TABLE("People"));
		expect(names.map(row => row[0])).toEqual(["alice", "bob", "carol", "dave", "erin"]);
		expect(browser.errors).toEqual([]);
	}, 20_000);

	test("a member sees their own numbers and nobody else's", async () => {
		// Only owners can sign in today, so bob signs in as one and is then a member.
		await mesh.admin({ cmd: "member-role", name: "bob", role: "owner" });
		await signIn("bob");
		// Everything the owner's first page asks has been answered before the role changes.
		await browser.go("#/me");
		await browser.see("$4.80");
		await mesh.admin({ cmd: "member-role", name: "bob", role: "member" });
		await signInAgain();
		await browser.see("Everything recorded about you");
		await browser.see("$4.80");
		const shown = await browser.view.evaluate<string>("document.body.innerText");
		expect(shown).not.toContain("openai/gpt-5.2-pro");
		expect(shown).not.toContain("carol");
		expect(await browser.view.evaluate<string[]>(`[...document.querySelectorAll(".app > .sidebar nav a span")].map(label => label.textContent)`)).toEqual(["My mesh"]);

		await browser.go("#/metrics");
		await browser.until(`location.hash === "#/me"`, "being sent back to My mesh");
		expect(browser.errors).toEqual([]);
		const refused = await browser.view.evaluate<number[]>(
			`Promise.all(["/api/v1/metrics/people", "/api/v1/people/${ids.get("carol")}/metrics"].map(path => fetch(path).then(answer => answer.status)))`,
		);
		expect(refused).toEqual([403, 403]);
		// The browser logs what it was refused; that was the point.
		browser.errors.length = 0;
	}, 30_000);

	/** The same session, read again, as after a reload. */
	const signInAgain = async () => {
		await browser.view.reload();
		await browser.until(`document.querySelector(".app") !== null`, "the console again");
	};

	test("with sums of groups only, no page shows a person's numbers", async () => {
		await signIn("alice");
		await browser.go("#/settings");
		await browser.see("Numbers about people");
		await browser.until(`document.querySelector('input[name="metrics"]') !== null`, "the switch");
		await browser.view.evaluate(`document.querySelectorAll('input[name="metrics"]')[1].focus()`);
		await browser.view.press("Space");
		await browser.see("cannot be undone");
		await browser.click("Collect only sums");
		await browser.closed();
		await browser.until(`document.querySelectorAll('input[name="metrics"]')[1].checked`, "groups only chosen");

		for (const page of [`#/metrics?of=person:${ids.get("bob")}`, `#/people/${ids.get("bob")}`, "#/me"]) {
			await browser.go(page);
			await browser.see("Numbers per person are not collected");
			const shown = await browser.view.evaluate<string>(`document.querySelector("main").innerText`);
			expect(shown).not.toContain("$4.80");
			expect(await browser.view.evaluate<number>(`document.querySelectorAll('table[aria-label="Every number"], table[aria-label="Models"]').length`)).toBe(0);
		}
		// A sum over two people would be theirs.
		const team = await browser.view.evaluate<string>(`fetch("/api/v1/teams").then(answer => answer.json()).then(body => body.items[0].id)`);
		for (const page of [`#/teams/${team}`, `#/metrics?of=team:${team}`]) {
			await browser.go(page);
			await browser.see("Too few people to show a sum");
		}
		for (const page of ["#/metrics", "#/overview"]) {
			await browser.go(page);
			// The sums stay.
			await browser.see("$14.30");
			const shown = await browser.view.evaluate<string>(`document.querySelector("main").innerText`);
			expect(shown).not.toContain("$4.80");
			expect(shown).not.toContain("People active");
		}
		await browser.go("#/metrics");
		await browser.see("Numbers per person are not collected");
		await browser.go("#/people");
		await browser.see("bob");
		expect(await browser.view.evaluate<string>(`document.querySelector("main").innerText`)).not.toMatch(/Est\. cost|Last activity|\$\d/);
		// The browser logs the sums it was refused; that was the point. Nothing else may be there.
		expect(browser.errors.filter(error => !/ 409 .*\/teams\/[^/]+\/metrics/.test(error))).toEqual([]);
	}, 40_000);
});
