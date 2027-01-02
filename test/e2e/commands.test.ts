import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { type Omp, until } from "../harness/omp";
import { command, heard, pair, type RelayHost, World } from "./world";

let world: World;
let relay: RelayHost;
let desktop: Omp;
let laptop: Omp;
let desk: string;
let lap: string;
let deskDir: string;

beforeAll(async () => {
	// On this machine only: the tests read what an omp writes beside itself.
	world = await World.create({ here: true });
	({ relay, desktop, laptop, desk, lap } = await pair(world, "web-app"));
	deskDir = join(world.root, "desktop", "code", "web-app");
}, 120_000);

afterEach(() => world.tell());
afterAll(() => world?.close());

const shell = async (omp: Omp, line: string) => String((await omp.rpc("bash", { command: line })).output);

test("/mesh lists what waits with sender and age, and /mesh take lets it in without a prompt", async () => {
	await desktop.tool("write", { path: `agent://${lap}?progress`, content: "JUST-NEWS take me" });
	await until("it is listed", async () => (new RegExp(`from ${desk}, (?:just now|\\d+ min ago)`).test(await command(laptop, "/mesh")) ? true : undefined));
	expect(await command(laptop, "/mesh")).toContain("1 message waits for your next prompt");
	const from = laptop.requests.length;
	const mark = laptop.frames.length;
	await command(laptop, "/mesh take");
	// The notice that the message came in may be shown first.
	await laptop.frame("the answer", mark, frame => frame.type === "extension_ui_request" && String(frame.message).includes("on its way into this conversation"));
	await until("the agent to read it", () => (heard(laptop, from).includes("take me") ? true : undefined));
	await until("nothing waits", async () => (/messages? waits?/.test(await command(laptop, "/mesh")) ? undefined : true));
});

test("saying No to joining is answered", async () => {
	const tablet = await world.omp("tablet", await world.checkout("tablet", "web-app", "git@github.com:acme/web-app.git"));
	expect(await command(tablet, `/mesh connect ${await relay.invite("alice")}`, false)).toContain("Not joined.");
	await tablet.close();
});

test("without a screen /mesh answers on stderr, and joining fails with what it needs", async () => {
	const headless = await world.omp("desktop", deskDir, { ui: false });
	await headless.rpc("prompt", { message: "/mesh" });
	const mark = headless.frames.length;
	await headless.rpc("prompt", { message: `/mesh connect ${await relay.invite("alice")}` });
	await headless.frame("the failure", mark, frame => frame.type === "extension_error" && String(frame.error).includes("joining needs a person to confirm"));
	const { stderr } = await headless.close();
	expect(stderr).toContain(`127.0.0.1:${relay.port}: `);
});

test("a new code also lies in a file that only the person can read", async () => {
	const said = await command(desktop, "/mesh connect");
	const code = /\/mesh connect ompm1:\S+/.exec(said)?.[0];
	const file = /cat (\S+) \| wl-copy/.exec(said)?.[1];
	// From the home directory, as `ssh` would run it.
	const found = await shell(desktop, `cd && ls -l ${file} && cat ${file}`);
	expect(found).toContain("-rw-------");
	expect(found).toContain(code!);
});

test("a push to a repository on this disk reads nothing, and naming agent:// is not writing to it", async () => {
	const hub = join(world.root, "hub.git");
	await shell(desktop, `git init -q --bare ${hub} && git -C ${hub} config remote.origin.url git@github.com:other/client.git && git add -A && git -c user.name=Alice -c user.email=alice@example.org commit -q -m first`);
	expect((await desktop.tool("bash", { command: `git push ${hub} HEAD` })).isError).toBe(false);
	const searched = await desktop.tool("bash", { command: "grep -c 'agent://' README.md || true" });
	expect(searched.isError).toBe(false);
	expect(searched.text).not.toContain("omp-mesh");
	expect(await command(desktop, "/mesh")).not.toContain("somebody else's");
	// Fetching from there does read it.
	await desktop.tool("bash", { command: `git fetch ${hub}` });
	expect(await command(desktop, "/mesh")).toContain("read something of github.com/other/client, which is somebody else's");
});

test("a suspended person is told so once, and is back by itself when that is lifted", async () => {
	const mark = desktop.frames.length;
	const told = () => desktop.frames.slice(mark).filter(frame => frame.type === "extension_ui_request" && frame.method === "notify" && String(frame.message).startsWith("omp-mesh: you are suspended on the relay at "));
	const first = async () => (await command(desktop, "/mesh")).split("\n", 2);
	await relay.admin("member", "suspend", "alice");
	await until("/mesh to say so", async () => ((await first())[1].startsWith("You are suspended on the relay at ") ? true : undefined));
	expect((await first())[0]).toContain(": suspended as ");
	// Some tries later.
	await Bun.sleep(5000);
	expect((await first())[0]).toContain(": suspended as ");
	expect(told()).toHaveLength(1);
	await relay.admin("member", "resume", "alice");
	await until("the connection again", async () => ((await first())[0].includes("connected as") ? true : undefined), 40_000);
}, 90_000);

test("a relay that stays away is mentioned once, in sentences", async () => {
	const mark = desktop.frames.length;
	const lost = () => desktop.frames.slice(mark).filter(frame => frame.type === "extension_ui_request" && frame.method === "notify" && String(frame.message).includes("out of reach for a minute"));
	await relay.stop();
	await until("the status to say so", async () => ((await command(desktop, "/mesh")).includes("reconnecting") ? true : undefined));
	// Known only once the first try to connect again has failed.
	await until("the reason", async () => ((await command(desktop, "/mesh")).includes("\nThe relay at ") ? true : undefined));
	await until("the notice", () => (lost().length > 0 ? true : undefined), 90_000);
	await relay.start();
	await until("the connection again", async () => ((await command(desktop, "/mesh")).includes("connected as") ? true : undefined), 40_000);
	expect(lost()).toHaveLength(1);
}, 150_000);
