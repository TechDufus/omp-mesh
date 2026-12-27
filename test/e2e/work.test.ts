/** What each agent works on, as the person's others see it: files by themselves, claims when it says so. */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { textOf } from "../harness/fake-provider";
import { type Omp, until } from "../harness/omp";
import { command, connected, heard, pair, World } from "./world";

let world: World;

beforeAll(async () => {
	world = await World.create();
});
afterEach(() => world.clear());
afterAll(() => world?.close());

const file = (omp: Omp, path: string, content = "x\n") => omp.tool("write", { path, content });
const peers = async (omp: Omp) => (await omp.tool("read", { path: "agent://peers" })).text;
// The conversation's own work is at the top level; another agent's work is nested under its address.
const ownWork = async (omp: Omp) => (await peers(omp)).match(/^- (?:changed|claimed) .+$/gm)?.join("\n");
const shows = (omp: Omp, what: string, there = true) => until(`${what} ${there ? "shown" : "gone"}`, async () => ((await command(omp, "/mesh")).includes(what) === there ? true : undefined), 30_000);
const code = (machine: string, project: string) => join(world.root, machine, "code", project);
/** The names of the tools the model was offered with this request. */
const offered = (request: Omp["requests"][number] | undefined) => (request?.tools ?? []).map(tool => tool.function?.name);
const withTools = (request: Omp["requests"][number]) => (request.tools ?? []).length > 0;

test("a file changed in another checkout is seen without a claim, and whoever changes it too is told, a subagent as well", async () => {
	// Another extension may take its time over every call, and omp asks it first.
	const { desktop, laptop, desk } = await pair(world, "changes", { ahead: 'export default pi => pi.on("tool_execution_start", () => Bun.sleep(150));\n' });
	const copy = await world.checkout("desktop", "changes-copy", "git@github.com:acme/changes.git");
	await file(desktop, join(copy, "src/api.ts"));
	await shows(laptop, "src/api.ts");
	// A name the laptop's checkout does not have is text of somebody else's, so its model is not shown it.
	expect(await peers(laptop)).toContain("changed 1 path not in your checkout");

	const here = join(code("laptop", "changes"), "src/api.ts");
	const from = laptop.requests.length;
	await file(laptop, join(code("laptop", "changes"), "src/other.ts"));
	expect(heard(laptop, from)).not.toContain("is not only yours");
	expect(heard(laptop, from)).toContain("another of your person's agents is at work in this repository");
	// omp drops the note beside a call that fails: it has to come with the one that works, in the same run.
	const both = laptop.turn([
		["edit", { path: here, input: `@@:open ${here}\n@@:find\nnot in there\n@@:rep\ny\n` }],
		["write", { path: here, content: "mine\n" }],
	]);
	await both.done();
	expect(both.outcomes().map(({ isError }) => isError)).toEqual([true, false]);
	expect(heard(laptop, from)).toContain(`\`src/api.ts\` is not only yours. Another of your person's agents: \`${desk}\` changed it`);
	expect(heard(laptop, from)).toContain(`If their change is not in your branch yet, then before you go on, ask them with \`write\` to \`agent://${desk}\``);
	expect(await readFile(here, "utf8")).toBe("mine\n");
	expect(await peers(laptop)).toContain("changed `src/api.ts`");

	// Every checkout this conversation has changed files in counts, not only the last one.
	await file(desktop, join(copy, "lib/only-there.ts"));
	const second = await world.checkout("laptop", "changes-second", "git@github.com:acme/changes.git");
	await laptop.tool("bash", { command: `mkdir -p ${second}/lib && echo x > ${second}/lib/only-there.ts` });
	await shows(laptop, "lib/only-there.ts");
	await file(laptop, join(second, "notes.md"));
	await file(laptop, join(code("laptop", "changes"), "notes.md"));
	expect(await peers(laptop)).toContain("`lib/only-there.ts`");

	// omp calls an edit failed that it applied to one of two files.
	await laptop.tool("bash", { command: "echo one > half.md && echo two > none.md" });
	const edit = (files: Record<string, string>) => laptop.tool("edit", { input: Object.entries(files).map(([path, old]) => `@@:open ${path}\n@@:find\n${old}\n@@:rep\nchanged\n`).join("") });
	const failed = [await edit({ "none.md": "not in there" }), await edit({ "none.md": "not in there", "half.md": "one" })];
	const now = await Promise.all(["none.md", "half.md"].map(name => readFile(join(code("laptop", "changes"), name), "utf8")));
	expect([failed.map(({ isError }) => isError), now]).toEqual([[true, true], ["two\n", "changed\n"]]);
	await shows(desktop, "half.md");
	// It drops what is said beside a call that is made from `eval`: the result of the cell has to say it.
	await file(desktop, join(copy, "nested/one.md"));
	await shows(laptop, "nested/one.md");
	const nested = laptop.requests.length;
	await laptop.tool("eval", { language: "js", code: 'await Promise.all(["one", "two"].map(name => tool.write({ path: `nested/${name}.md`, content: "x" })))' });
	expect(heard(laptop, nested)).toContain(`\`nested/one.md\` is not only yours. Another of your person's agents: \`${desk}\` changed it`);
	await shows(desktop, "nested/two.md");
	expect(await command(desktop, "/mesh")).not.toContain("none.md");

	const before = laptop.requests.length;
	const task = `do it\nSCRIPT:${JSON.stringify([["write", { path: here, content: "theirs\n" }]])}`;
	await laptop.turn([["task", { context: "probe", i: "x", tasks: [{ name: "Probe", solutionSpace: "one", task }] }], ["wait", {}]]).done(60_000);
	await until("the subagent's note", () => (heard(laptop, before).includes("tell your main agent, which can ask them") ? true : undefined));
	expect(await readFile(here, "utf8")).toBe("theirs\n");
});

test("the tool is offered only where it works: on a relay from the first prompt on, after a resume as before, also when joined later, and to no subagent", async () => {
	const { desktop, laptop, lap } = await pair(world, "offer");
	// A run that a message starts passes none of the events that a prompt does.
	await desktop.tool("write", { path: `agent://${lap}`, content: "JUST-NEWS the port changed" });
	expect(offered(await until("the laptop wakes", () => laptop.requests.find(request => withTools(request) && heard({ requests: [request] }).includes("the port changed"))))).toContain("mesh");
	const task = `do it\nSCRIPT:${JSON.stringify([["bash", { command: "true" }]])}`;
	await desktop.turn([["task", { context: "probe", i: "x", tasks: [{ name: "Probe", solutionSpace: "one", task }] }], ["wait", {}]]).done(60_000);
	// The main agent's own prompt holds the task too, but as JSON, without a line break.
	const probe = desktop.requests.find(request => withTools(request) && request.messages.some(message => textOf(message.content).includes("do it\nSCRIPT:")));
	expect(offered(probe)).toContain("bash");
	expect(offered(probe)).not.toContain("mesh");
	const joinCode = /ompm1:\S+/.exec(await command(desktop, "/mesh connect"))?.[0];
	await desktop.close();

	// Nothing is waited for between the start and the prompt.
	const again = await world.omp("desktop", code("desktop", "offer"));
	await again.turn([], "at once\n").done();
	const first = again.requests.find(withTools);
	expect(offered(first)).toContain("mesh");
	await again.close();
	// The provider has this conversation cached with these tools: a resume that sent others would pay for all of it again.
	const resumed = await world.omp("desktop", code("desktop", "offer"), { args: ["--continue"] });
	await resumed.turn([], "and on\n").done();
	const next = resumed.requests.find(withTools);
	expect(heard(resumed)).toContain("at once");
	expect(next?.tools).toEqual(first?.tools);
	expect(next?.messages[0]).toEqual(first?.messages[0]);
	expect(heard(resumed)).not.toContain("Tool availability changed");

	const tower = await world.omp("tower", await world.checkout("tower", "offer", "git@github.com:acme/offer.git"));
	await tower.turn([], "hello\n").done();
	expect(offered(tower.requests.findLast(withTools))).toContain("bash");
	expect(offered(tower.requests.findLast(withTools))).not.toContain("mesh");
	await command(tower, `/mesh connect ${joinCode}`);
	await tower.rpc("new_session");
	await connected(tower);
	await tower.turn([], "hello again\n").done();
	expect(offered(tower.requests.findLast(withTools))).toContain("mesh");
}, 180_000);

test("the files a conversation changed come back with it, also after omp was killed, and a copy of it does not have them", async () => {
	const { desktop, laptop: first, lap } = await pair(world, "switches");
	const { sessionFile } = await first.rpc("get_state");
	await file(first, "docs/one.md");
	await shows(desktop, "docs/one.md");
	await first.rpc("new_session");
	await shows(desktop, "docs/one.md", false);
	await first.rpc("switch_session", { sessionPath: sessionFile });
	await shows(desktop, "docs/one.md");
	await file(first, "docs/two.md");
	await first.kill();

	const laptop = await world.omp("laptop", code("laptop", "switches"), { args: ["--continue"] });
	expect(await connected(laptop)).toBe(lap);
	for (const copy of ["branch", "fork"]) {
		const own = await ownWork(laptop);
		for (const name of ["docs/one.md", "docs/two.md"]) expect(own).toContain(name);
		const messages = (await laptop.rpc("get_branch_messages")).messages as { entryId: string }[];
		await laptop.rpc(copy, { entryId: messages.at(-1)?.entryId });
		await connected(laptop);
		expect(await ownWork(laptop)).toBeUndefined();
		await laptop.rpc("switch_session", { sessionPath: sessionFile });
		expect(await connected(laptop)).toBe(lap);
	}
});

test("a claim is seen until omp closes, outlives a restart of the relay, is back on a resume, and its release names who ran into it", async () => {
	const { relay, desktop, laptop: first, desk, lap } = await pair(world, "claims");
	const claimed = await first.tool("mesh", { op: "claim", issue: 12, paths: ["src"] });
	expect(claimed.text).toContain("Claimed: issue 12, `src` in github.com/acme/claims. Your person's other agents see it. Nobody else is at work on it");
	// Only the laptop's names the folder: the desktop claims the issue as well.
	await shows(desktop, "claimed #12: src");
	const from = desktop.requests.length;
	await file(desktop, join(code("desktop", "claims"), "src/new.ts"));
	expect(heard(desktop, from)).toContain(`\`src/new.ts\` is not only yours. Another of your person's agents: \`${lap}\` claimed the folder \`src\` less than a minute ago`);
	expect(heard(desktop, from)).toContain("for issue 12");
	expect((await desktop.tool("mesh", { op: "claim", issue: 12 })).text).toContain(`Also at work on it: \`${lap}\` claimed issue 12`);
	await until("the laptop's agent is told", async () => {
		await first.turn([], "go on\n").done();
		return heard(first).includes(`\`${desk}\` claimed issue 12`) ? true : undefined;
	});
	expect(heard(first)).toContain("They came after you: go on unless you hear from them.");
	expect((await first.tool("mesh", { op: "claim", paths: ["src", "/etc/hosts"] })).text).toBe("Nothing was done: `/etc/hosts` is in no repository of this conversation's projects.");
	// As the first note says: a conversation that was not offered the tool yet calls it there.
	expect((await first.tool("eval", { language: "js", code: 'console.log((await tool.mesh({"op": "claim", "paths": ["docs"]})).text)' })).text).toContain("Claimed: `docs` in github.com/acme/claims.");
	expect((await first.tool("mesh", { op: "release", paths: ["docs"] })).text).toContain("Released: `docs` in github.com/acme/claims.");

	await relay.stop();
	await Bun.sleep(500);
	expect((await first.tool("mesh", { op: "claim", paths: ["src/new.ts"] })).text).toContain("who else is at work on it is not known");
	await relay.start();
	await connected(desktop);
	await shows(desktop, "claimed #12: src");
	await until("the laptop's agent is told who is at work on it", async () => {
		await first.turn([], "go on\n").done();
		return heard(first).includes(`Also at work on it: \`${desk}\` changed \`src/new.ts\``) ? true : undefined;
	});
	await first.tool("mesh", { op: "release", paths: ["src/new.ts"] });

	await file(first, "docs/mine.md");
	await shows(desktop, "docs/mine.md");
	await first.close();
	relay.ahead += 2 * 60_000;
	for (const what of ["claimed #12: src", "docs/mine.md"]) await shows(desktop, what, false);
	expect((await desktop.tool("mesh", { op: "claim", paths: ["docs/mine.md"] })).text).toContain("Nobody else is at work on it");
	const laptop = await world.omp("laptop", code("laptop", "claims"), { args: ["--continue"] });
	expect(await connected(laptop)).toBe(lap);
	for (const what of ["claimed #12: src", "docs/mine.md"]) await shows(desktop, what);
	// The desktop knows of nobody to ask.
	await until("the laptop's agent is told", async () => {
		await laptop.turn([], "go on\n").done();
		return heard(laptop).includes(`\`${desk}\` claimed \`docs/mine.md\``) ? true : undefined;
	}, 40_000);
	expect(heard(laptop)).toMatch(/claimed `docs\/mine.md` [^\n]*Before you go on, ask them/);
	await desktop.tool("mesh", { op: "release", paths: ["docs/mine.md"] });
	expect(await ownWork(laptop)).toContain("claimed issue 12, `src`");
	await until("both see each other again", async () => ((await command(laptop, "/mesh")).includes(desk) ? true : undefined));
	const released = await laptop.tool("mesh", { op: "release" });
	expect(released.text).toContain("Released: issue 12, `src` in github.com/acme/claims.");
	expect(released.text).toContain(`\`${desk}\` worked on the same meanwhile`);
	await shows(desktop, "claimed #12: src", false);

	// Neither has the file yet: the name is the agent's own word.
	await laptop.tool("mesh", { op: "claim", paths: ["later/plan.md", "later/secret.md"] });
	await shows(desktop, "later/plan.md");
	const plan = (await desktop.tool("mesh", { op: "claim", paths: ["later/plan.md"] })).text;
	expect(plan).toContain(`Also at work on it: \`${lap}\` claimed \`later/plan.md\` (less than a minute ago). Before you start`);
	expect(plan).not.toContain("secret");

	// The branch says it as well as a claim does.
	await laptop.tool("bash", { command: "git switch -q -c issue-14" });
	await laptop.turn([], "go on\n").done();
	await until("the laptop is seen on the issue", async () => ((await desktop.tool("read", { path: "agent://peers" })).text.includes("issue 14") ? true : undefined), 40_000);
	expect((await desktop.tool("mesh", { op: "claim", issue: 14 })).text).toContain(`Also at work on it: \`${lap}\` is on a branch for issue 14. Before you start, ask them with \`write\` to \`agent://${lap}\``);

	// Whoever comes onto an issue by a branch after it was claimed is the one to ask.
	await desktop.tool("mesh", { op: "claim", issue: 15 });
	await shows(laptop, "claimed #15");
	relay.ahead += 60_000;
	await Bun.sleep(6000);
	await laptop.tool("bash", { command: "git switch -q -c issue-15" });
	await until("the laptop's agent is told", async () => {
		await laptop.turn([], "go on\n").done();
		return heard(laptop).includes(`\`${desk}\` claimed issue 15`) ? true : undefined;
	}, 40_000);
	expect(heard(laptop)).toMatch(/claimed issue 15 [^\n]*Before you go on, ask them/);

	// One that read something outside the relay shows nobody its issue, and hears of a claim on it all the same.
	const foreign = await world.checkout("laptop", "client", "git@github.com:other/client.git");
	await laptop.tool("read", { path: join(foreign, "README.md") });
	await laptop.tool("bash", { command: "git switch -q -c issue-16" });
	// A change in a folder it has not been in has it look at the branch; the second one is sent after that.
	for (const what of ["held/one.md", "held-too/two.md"]) {
		await file(laptop, what);
		await shows(desktop, what);
	}
	expect((await desktop.tool("mesh", { op: "claim", issue: 16 })).text).toContain("Nobody else is at work on it");
	await until("the held one is told", async () => {
		await laptop.turn([], "go on\n").done();
		return heard(laptop).includes(`\`${desk}\` claimed issue 16`) ? true : undefined;
	}, 40_000);
	expect(heard(laptop)).toMatch(/claimed issue 16 [^\n]*Before you go on, ask them/);
}, 180_000);
