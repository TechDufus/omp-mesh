/** What a person does with `/mesh`, and what a machine that joined early finds out later. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { generateKey, type KeyPair, newNonce, newSecret, parseClientFrame, type RelayFrame, signStatement } from "@omp-mesh/protocol";
import { joinArguments, registerCommands } from "../src/commands";
import { RelayStore } from "../src/config";
import { Mesh } from "../src/mesh";
import { createWorld, type World } from "./git-fixture";
import { ompApi } from "./omp-api";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

let relay: KeyPair;
let server: Bun.Server<undefined>;
/** What the relay lists now: project name to repositories. */
let listed: Record<string, string[]>;
let fetched: number;
let agentDir: string;
let mesh: Mesh;
let asked: string[];
/** What the dialogs said under their titles. */
let details: string;
let said: string[];
let agree: boolean;
let count = 0;
/** Who the relay says an open code joins; undefined as for a code that was used. */
let joins: string | undefined;
/** What the relay says to `enroll`: how many other devices the person has, or a refusal. */
let enrolling: { others: number } | "refused";
/** Devices that signed off, and whether the relay answers that. */
let left: string[];
let confirmsLeaving: boolean;
/** Only live status tests answer the conversation handshake. */
let onHello: ((socket: Bun.ServerWebSocket<undefined>) => void) | undefined;
let onStatus: (() => void) | undefined;

beforeEach(() => {
	relay = generateKey();
	listed = {};
	fetched = 0;
	asked = [];
	details = "";
	said = [];
	agree = true;
	joins = "alice";
	enrolling = { others: 0 };
	left = [];
	confirmsLeaving = true;
	onHello = onStatus = undefined;
	agentDir = path.join(world.dir, `agent-${count++}`);
	mesh = new Mesh(agentDir);
	const catalog = (): RelayFrame => {
		const payload = JSON.stringify({ version: 1, projects: Object.entries(listed).map(([name, remotes]) => ({ name, remotes })) });
		return { t: "catalog", payload, sig: signStatement(relay, ["catalog", relay.publicKey, payload]) };
	};
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			message(socket, data) {
				const frame = parseClientFrame(String(data));
				if (frame.t === "hi") {
					const nonce = newNonce();
					const member = frame.code ? joins : undefined;
					socket.send(JSON.stringify({ t: "challenge", relay_key: relay.publicKey, nonce, owners: [], member, sig: signStatement(relay, ["challenge", relay.publicKey, frame.nonce, nonce, [], member ?? ""]) } satisfies RelayFrame));
				} else if (frame.t === "catalog_get") {
					fetched++;
					socket.send(JSON.stringify(catalog()));
					socket.close();
				} else if (frame.t === "enroll") {
					if (enrolling === "refused") socket.send(JSON.stringify({ t: "error", code: "unauthorized" } satisfies RelayFrame));
					else {
						socket.send(JSON.stringify({ t: "enrolled", device: Bun.randomUUIDv7(), member: "alice", name: "desk", others: enrolling.others } satisfies RelayFrame));
						socket.send(JSON.stringify(catalog()));
					}
					socket.close();
				} else if (frame.t === "hello") onHello?.(socket);
				else if (frame.t === "status") onStatus?.();
				else if (frame.t === "leave") {
					if (confirmsLeaving) {
						left.push(frame.device);
						socket.send(JSON.stringify({ t: "left" } satisfies RelayFrame));
					}
					socket.close();
				}
			},
		},
	});
});
afterEach(async () => {
	mesh.close("bye");
	await server.stop(true);
});

const host = () => `127.0.0.1:${server.port}`;

/** A machine that joined when the relay listed `then`, under `owners`. */
function joinedThen(owners: string[], then: Record<string, string[]> = {}): RelayStore {
	const key = generateKey();
	const store = RelayStore.create(
		mesh.root,
		{ key: relay.publicKey, url: `ws://${host()}`, member: "alice", device: Bun.randomUUIDv7(), deviceName: "laptop", owners, checkouts: {}, trusted: [key.publicKey], minted: {} },
		key,
	);
	const payload = JSON.stringify({ version: 0, projects: Object.entries(then).map(([name, remotes]) => ({ name, remotes })) });
	store.setCatalog(payload, signStatement(relay, ["catalog", relay.publicKey, payload]));
	return store;
}

const ui = {
	confirm: async (title: string, message: string) => {
		asked.push(title);
		details += message;
		return agree;
	},
	notify: (text: string) => void said.push(text),
	setStatus: () => statusDrawn?.(),
	setWidget: () => {},
	select: async () => undefined,
};
/** Told whenever the plugin draws its status line, as it does when the connection changes. */
let statusDrawn: (() => void) | undefined;
const pi = ompApi();

/** A conversation just opened in `cwd`. */
function conversation(cwd: string): ExtensionCommandContext {
	const id = Bun.randomUUIDv7();
	const sessionManager = { getSessionId: () => id, getEntries: () => [], getHeader: () => undefined, getCwd: () => cwd, getSessionFile: () => undefined };
	return { sessionManager, hasUI: true, ui } as unknown as ExtensionCommandContext;
}

async function open(cwd: string): Promise<ExtensionCommandContext> {
	const ctx = conversation(cwd);
	mesh.bind(pi, ctx);
	await mesh.ready;
	return ctx;
}

async function command(args: string, ctx: ExtensionCommandContext): Promise<string> {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	registerCommands({ ...pi, registerCommand: (_name: string, options: { handler: typeof handler }) => (handler = options.handler) } as unknown as ExtensionAPI, mesh);
	said = [];
	await handler?.(args, ctx);
	return said.join("\n");
}

const repo = (name: string, origin: string) => world.repo(`${name}-${count}`, { origin });

describe("a machine that joined before the relay listed a repository", () => {
	test("connects once a project was added, after asking about its owner", async () => {
		const store = joinedThen([]);
		listed = { "web-app": ["github.com/acme/web"] };
		await open(repo("web", "https://github.com/acme/web"));
		expect(asked).toEqual([`${host()} now also covers github.com/acme`]);
		expect(mesh.record.relay).toBe(store.settings.key);
	});

	test("connects in a repository of an owner that came later", async () => {
		const then = { "web-app": ["github.com/acme/web"] };
		const store = joinedThen(["github.com/acme"], then);
		listed = { ...then, tool: ["github.com/acme-labs/tool"] };
		await open(repo("tool", "https://github.com/acme-labs/tool"));
		expect(asked).toEqual([`${host()} now also covers github.com/acme-labs`]);
		expect(details).toContain("does not give you access to projects");
		expect(mesh.record.relay).toBe(store.settings.key);
	});

	test("asks the relay once in a while, not for every conversation", async () => {
		joinedThen([]);
		const elsewhere = repo("own", "https://github.com/alice/blog");
		await open(elsewhere);
		await open(elsewhere);
		expect(fetched).toBe(1);
		expect(asked).toEqual([]);
		expect(mesh.record.relay).toBeNull();
	});

	test("asks and connects when omp is opened again, however recently the last one looked", async () => {
		const store = joinedThen([]);
		const cwd = repo("late", "https://github.com/acme/web");
		await open(cwd);
		listed = { "web-app": ["github.com/acme/web"] };
		mesh.close("bye");
		// Another process: nothing of the one before it is in memory.
		mesh = new Mesh(agentDir);
		await open(cwd);
		expect(asked).toEqual([`${host()} now also covers github.com/acme`]);
		expect(mesh.record.relay).toBe(store.settings.key);
	});

	test("/mesh says why it is not connected, and /mesh connect takes a No back", async () => {
		const store = joinedThen([]);
		listed = { "web-app": ["github.com/acme/web"] };
		agree = false;
		const ctx = await open(repo("refused", "https://github.com/acme/web"));
		expect(await command("", ctx)).toContain(`You said No to github.com/acme on ${host()}. /mesh connect asks again.`);
		agree = true;
		expect(await command("connect", ctx)).toContain(`This conversation is connected to ${host()}.`);
		expect(mesh.record.relay).toBe(store.settings.key);
	});
});

describe("/mesh", () => {
	test("on a machine that joined nothing says how to join", async () => {
		const ctx = await open(repo("none", "https://github.com/acme/web"));
		for (const args of ["", "connect"]) expect(await command(args, ctx)).toContain("has not joined a relay. Ask whoever runs one for a code, then: /mesh connect <code>");
		expect(await command("leave", ctx)).toContain("there is nothing to leave");
	});

	test("asks the relay operator to check registration and access when a repository is not visible", async () => {
		joinedThen(["github.com/acme"]);
		const ctx = await open(repo("unlisted", "https://github.com/acme/web"));
		const text = await command("", ctx);
		expect(text).toContain("could not connect for this checkout (github.com/acme/web)");
		expect(text).toContain("check that the repository is on a project and that you have access to it");
	});

	test("leave tells the relay, forgets the key and says what stays behind", async () => {
		const then = { "web-app": ["github.com/acme/web"] };
		const store = joinedThen(["github.com/acme"], then);
		listed = then;
		const ctx = await open(repo("leave", "https://github.com/acme/web"));
		const text = await command("leave", ctx);
		expect(text).toContain(`Left ${host()}.`);
		expect(text).toContain(`does not delete ${mesh.root}`);
		expect(existsSync(store.dir)).toBe(false);
		expect(await command("", ctx)).toContain("belongs to a relay this machine is no longer on");
	});
});

describe("/mesh without a screen", () => {
	const headless = async (name: string) => ({ ...(await open(repo(name, "https://github.com/alice/blog"))), hasUI: false }) as ExtensionCommandContext;

	test("answers on stderr, where omp's own commands answer", async () => {
		const ctx = await headless("headless");
		const written: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation(chunk => written.push(String(chunk)) > 0);
		try {
			expect(await command("", ctx)).toBe("");
		} finally {
			stderr.mockRestore();
		}
		expect(written.join("")).toContain("This machine has not joined a relay.");
	});

	test("fails with what is needed instead of joining or leaving without anyone to confirm", async () => {
		const ctx = await headless("headless-join");
		const code = `ompm1:${Bun.randomUUIDv7()}:${newSecret()}:${relay.publicKey}@ws://${host()}`;
		await expect(command(`connect ${code}`, ctx)).rejects.toThrow("joining needs a person to confirm whose machine this becomes. Run it in omp with a screen, or over RPC without --no-ui");
		expect(RelayStore.all(mesh.root, () => {})).toEqual([]);
		joinedThen([]);
		await expect(command("leave", ctx)).rejects.toThrow("leaving needs a person to confirm it");
		expect(RelayStore.all(mesh.root, () => {})).toHaveLength(1);
	});
});

describe("/mesh on a conversation of a relay", () => {
	const connected = async (name: string) => {
		const then = { "web-app": ["github.com/acme/web"] };
		joinedThen(["github.com/acme"], then);
		listed = then;
		return open(repo(name, "https://github.com/acme/web"));
	};

	test("distinguishes loss of the last project from loss of the relay connection", async () => {
		const address = "alice@laptop.1";
		const epoch = Bun.randomUUIDv7();
		const welcome = (socket: Bun.ServerWebSocket<undefined>, joined: string[]) =>
			socket.send(JSON.stringify({ t: "welcome", address, member: "alice", joined, visiting: [], open: [], epoch, vouched: true } satisfies RelayFrame));
		const live = Promise.withResolvers<Bun.ServerWebSocket<undefined>>();
		const admitted = Promise.withResolvers<void>();
		onHello = socket => {
			welcome(socket, ["web-app"]);
			live.resolve(socket);
		};
		onStatus = admitted.resolve;
		const ctx = await connected("revoked-project");
		const socket = await live.promise;
		await admitted.promise;
		expect((await command("", ctx)).split("\n", 1)[0]).toBe(`${host()}: connected as ${address}`);

		const revoked = Promise.withResolvers<void>();
		onStatus = revoked.resolve;
		welcome(socket, []);
		await revoked.promise;
		const text = await command("", ctx);
		expect(text.split("\n", 1)[0]).toBe(`${host()}: relay connected as ${address}; no project access for this conversation`);
		expect(text).not.toContain("web-app: nobody else here yet");
	});

	test("says why the relay is away in sentences of its own", async () => {
		await server.stop(true);
		const down = Promise.withResolvers<void>();
		statusDrawn = () => {
			if (mesh.linkState === "down") down.resolve();
		};
		const ctx = await connected("away");
		await down.promise;
		statusDrawn = undefined;
		const text = await command("", ctx);
		expect(text).toContain(`\nThe relay at ${host()} is not reachable. Check that it runs`);
		expect(text).not.toContain("Because");
	});

	test("removes the file with a code when its time is up, not a later one's, and an expired one at the next start", async () => {
		const ctx = await connected("code-file");
		Object.defineProperty(mesh, "linkState", { get: () => "up" });
		let made = 0;
		spyOn(mesh, "makeCode").mockImplementation(async () => `ompm1:code-${++made}`);
		// The test must not replace what the person has on their clipboard.
		const copy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const file = path.join(mesh.root, "join-code");
		try {
			jest.useFakeTimers();
			await command("connect", ctx);
			jest.advanceTimersByTime(9 * 60_000);
			// Another omp of the machine made a code of its own.
			writeFileSync(file, "/mesh connect ompm1:theirs\n");
			jest.advanceTimersByTime(2 * 60_000);
			expect(existsSync(file)).toBe(true);
			await command("connect", ctx);
			jest.advanceTimersByTime(10 * 60_000);
			expect(existsSync(file)).toBe(false);
		} finally {
			jest.useRealTimers();
			copy.mockRestore();
		}
		// Left by an omp that ended before the time was up.
		writeFileSync(file, "/mesh connect ompm1:old\n");
		const before = new Date(Date.now() - 11 * 60_000);
		utimesSync(file, before, before);
		// Registers the commands anew, as a start does.
		await command("help", ctx);
		expect(existsSync(file)).toBe(false);
	});

	test("names the limit on runs only where the person set one, and takes only a whole number from 1 for one", async () => {
		const ctx = await connected("limited");
		expect(await command("", ctx)).not.toMatch(/run\(s\) an hour|limit on runs/);
		for (const [set, limit] of [[20, 20], [1, 1], [0, undefined], [-3, undefined], [2.5, undefined], ["20", undefined]] as const) {
			mesh.store?.update({ maxRunsPerHour: set as number });
			expect(mesh.store?.maxRunsPerHour).toBe(limit);
			const said = await command("", ctx);
			if (limit) expect(said).toContain(`at most ${limit} run${limit === 1 ? "" : "s"} an hour in a conversation here, as you set in ${path.join(mesh.store?.dir ?? "", "relay.json")}`);
			else expect(said).toContain(`no limit on runs from your own agents here: maxRunsPerHour is ${JSON.stringify(set)} in `);
		}
	});

	test("lists as many messages as it counts, with what the relay says of those that are not here", async () => {
		const ctx = await connected("waiting");
		const [here, there] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
		spyOn(mesh, "pending").mockReturnValue([{ delivery: here, from: "alice@web-app.2", age_s: 90, text: "ready?", limited: true }]);
		spyOn(mesh, "waitingAtRelay").mockReturnValue([
			{ delivery: here, from: "alice@web-app.2", age_s: 90, why: "other" },
			{ delivery: there, from: "alice@web-app.3", age_s: 7200, why: "rate" },
		]);
		Object.defineProperty(mesh, "waiting", { get: () => 4 });
		expect(await command("", ctx)).toContain(
			[
				"4 messages wait for your next prompt, 2 of them also for room in the limit you set. /mesh take lets them in now.",
				"  from alice@web-app.3, 2 h ago (waits for room in the limit you set), still at the relay",
				"  from alice@web-app.2, 1 min ago (waits for room in the limit you set): ready?",
				"  and 2 more at the relay",
			].join("\n"),
		);
	});
});

describe("joining through /mesh connect", () => {
	/** A code as the relay's command line makes one: no device of the person vouches for it. */
	const fromRelay = () => `ompm1:${Bun.randomUUIDv7()}:${newSecret()}:${relay.publicKey}@ws://${host()}`;
	const elsewhere = () => conversation(repo("join", "https://github.com/alice/blog"));

	test("warns that the person's other machines do not know this one", async () => {
		enrolling = { others: 1 };
		const text = await command(`connect ${fromRelay()}`, elsewhere());
		expect(text).toContain("none of your other machines has vouched for this one yet, so it gets no messages and cannot send.");
		expect(text).toContain("Run /mesh connect on a machine that is already in and paste that code here, or have the old machines removed");
		expect(text).toContain("The relay has 1 other machine of yours.");
	});

	test("asks with the name of the person the code joins, and warns against a code from somebody else", async () => {
		joins = "mallory";
		agree = false;
		expect(await command(`connect ${fromRelay()}`, elsewhere())).toBe("Not joined.");
		expect(asked).toEqual([`Join ${host()} as mallory?`]);
		expect(details).toContain("This machine will then count as mallory's, so say No if the code came from somebody else, or if mallory is not you.");
		expect(details).toContain("automatically lets members exchange encrypted direct messages");
		expect(details).toContain("wake an idle agent but grants no tool permissions");
		expect(details).not.toContain("It is joined there as");
	});

	test("says when the machine is joined there as another person", async () => {
		joinedThen([]);
		joins = "bob";
		agree = false;
		await command(`connect ${fromRelay()}`, elsewhere());
		expect(details).toContain("It is joined there as alice now; going on replaces that.");
	});

	test("saves nothing when the relay enrolls another person than it asked about", async () => {
		joins = "bob";
		expect(await command(`connect ${fromRelay()}`, elsewhere())).toContain("asked about joining as bob and then answered as alice. Nothing was saved");
		expect(RelayStore.all(mesh.root, () => {})).toEqual([]);
	});

	test("again removes the old device once the new one is in, and does not count it as another machine", async () => {
		const old = joinedThen([]).settings.device;
		enrolling = { others: 1 };
		const text = await command(`connect ${fromRelay()}`, elsewhere());
		expect(left).toEqual([old]);
		expect(text).toContain("had joined before as alice on laptop; the relay has removed that one");
		expect(text).not.toContain("do not know this one");
	});

	test("again that fails keeps the old membership", async () => {
		const before = joinedThen([]).settings;
		enrolling = "refused";
		expect(await command(`connect ${fromRelay()}`, elsewhere())).toContain("does not take this code");
		expect(left).toEqual([]);
		expect(RelayStore.all(mesh.root, () => {}).map(store => store.settings.device)).toEqual([before.device]);
	});

	test("again names the old device when the relay cannot be told to remove it", async () => {
		joinedThen([]);
		confirmsLeaving = false;
		expect(await command(`connect ${fromRelay()}`, elsewhere())).toContain("Have whoever runs the relay remove alice's device laptop.");
	});
});

describe("what follows /mesh connect", () => {
	const made = { id: Bun.randomUUIDv7(), secret: newSecret(), relayKey: newSecret(), url: "wss://relay.example.org" };
	const code = `ompm1:${made.id}:${made.secret}:${made.relayKey}@${made.url}`;

	test("takes a code however copying wrapped it, the command copied along or not, and a name for the machine", () => {
		const wrapped = `${code.slice(0, 40)}\n  ${code.slice(40, 90)} \r\n${code.slice(90)}`;
		expect(joinArguments(wrapped)).toEqual({ code: made });
		expect(joinArguments(`/mesh connect ${wrapped}`)).toEqual({ code: made });
		expect(joinArguments(`${wrapped} as Desk-2`)).toEqual({ code: made, name: "desk-2" });
	});

	test("says what is wrong with what is no code", () => {
		expect(() => joinArguments("abc123")).toThrow("one starts with ompm1:");
		expect(() => joinArguments(code.slice(0, 60))).toThrow("not a complete code. Copy it whole");
		expect(() => joinArguments(code.replace("wss://relay.example.org", "ws://relay.example.org"))).toThrow("has to be reached over wss://");
		expect(() => joinArguments(`${code} as me`)).toThrow("a machine cannot be called me. Use up to 24 letters, digits and hyphens, and not main, me, all, peers, parent or anyone");
	});
});
