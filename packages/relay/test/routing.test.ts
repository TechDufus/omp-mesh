import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ClientFrame, GRACE_MS, HOUR, MESSAGE_TTL_MS, MINUTE, type RelayFrameOf, RELAY_WARMUP_MS } from "@omp-mesh/protocol";
import { type Device, Mesh, type Peer } from "./harness";

let mesh: Mesh;
let devices: Record<"alice" | "bob" | "desk" | "carol", Device>;

beforeEach(async () => {
	mesh = await Mesh.team();
	devices = {
		alice: await mesh.device("alice"),
		bob: await mesh.device("bob"),
		desk: await mesh.device("bob", "desk"),
		carol: await mesh.device("carol"),
	};
});
afterEach(() => mesh.stop());

const alice = () => mesh.open(devices.alice, { projects: ["web-app"] });
const issue = (repo: string, number: number) => ({ repo, number });
const askApi = { to: "anyone@api", project: "api" };
/** Longer than the relay waits between two lists of one project. */
const PRESENCE_MS = 1500;

function status(peer: Peer, typed_ago_s: number, number?: number): Promise<Peer> {
	peer.write({ t: "status", state: "idle", typed_ago_s, issue: number === undefined ? undefined : issue("github.com/acme/api", number) });
	return peer.sync();
}

describe("choosing a conversation", () => {
	test("the same issue wins over where the person typed last, which wins over the newest", async () => {
		const sender = await mesh.open(devices.alice, { projects: ["web-app"] });
		const same = await mesh.open(devices.bob);
		const typed = await mesh.open(devices.desk);
		for (const [peer, ago, number] of [[sender, 0, 7], [same, 600, 7], [typed, 5, 8]] as const) {
			peer.write({ t: "status", state: "idle", typed_ago_s: ago, issue: issue("github.com/acme/web-app", number) });
			await peer.sync();
		}
		const first = await sender.say({ to: "bob@web-app", project: "web-app" });
		expect((await same.drain("offer")).map(o => o.delivery)).toEqual([first.id]);
		sender.write({ t: "status", state: "idle" });
		await sender.sync();
		const second = await sender.say({ to: "bob@web-app", project: "web-app" });
		expect((await typed.drain("offer")).map(o => o.delivery)).toEqual([second.id]);
	});

	test("me@project goes to another of my conversations, never the sending one", async () => {
		const one = await mesh.open(devices.bob);
		const alone = await one.say({ to: "bob@web-app", project: "web-app" });
		expect(alone.state).toBe("pending");
		expect(await one.drain("offer")).toEqual([]);
		const two = await mesh.open(devices.desk);
		expect((await two.next("offer")).delivery).toBe(alone.id);
		expect(await one.say({ to: one.address, project: "web-app" })).toMatchObject({ error: "not_found" });
	});
});

describe("a message to one's own other agents", () => {
	const toOwn = { to: "bob@web-app", project: "web-app" };

	test("does not come back to the machine it left, but waits for another one", async () => {
		const sender = await mesh.open(devices.bob);
		const sent = await sender.say(toOwn);
		sender.write({ t: "bye" });
		await sender.closed;
		mesh.advance(1000);
		const reopened = await mesh.open(devices.bob, { opened: true });
		expect(await reopened.drain("offer")).toEqual([]);
		reopened.write({ t: "take_held", max_bytes: 65_536 });
		expect(await reopened.drain("grant")).toEqual([]);
		const other = await mesh.open(devices.desk, { opened: true });
		expect((await other.next("offer")).delivery).toBe(sent.id);
	});

	test("held on the other machine, it is not counted for nor given to a conversation opened later on the one it left", async () => {
		const sender = await mesh.open(devices.bob);
		const other = await mesh.open(devices.desk);
		const sent = await sender.say(toOwn);
		const offer = await other.next("offer");
		await other.ack(sent.id, offer.attempt, "held");
		sender.write({ t: "bye" });
		await sender.closed;
		mesh.advance(1000);
		const reopened = await mesh.open(devices.bob, { opened: true });
		expect((await reopened.next("waiting")).count).toBe(0);
		reopened.write({ t: "take_held", max_bytes: 65_536 });
		expect(await reopened.drain("grant")).toEqual([]);
		other.write({ t: "take_held", max_bytes: 65_536 });
		expect((await other.next("grant")).delivery).toBe(sent.id);
	});

	test("is judged for the way back one message at a time, though they share a destination", async () => {
		const sender = await mesh.open(devices.bob);
		await sender.say(toOwn);
		mesh.advance(1000);
		const reopened = await mesh.open(devices.bob, { opened: true, projects: [] });
		mesh.advance(1000);
		const late = await sender.say(toOwn);
		// Both are looked at together now, the older one first.
		reopened.write({ t: "projects", names: ["web-app"] });
		expect((await reopened.drain("offer")).map(o => o.delivery)).toEqual([late.id]);
	});

	test("for a conversation on the same machine, it goes to the one opened there after that has ended", async () => {
		const sender = await mesh.open(devices.bob);
		const beside = await mesh.open(devices.bob);
		beside.write({ t: "retire" });
		await beside.closed;
		const sent = await sender.say({ to: beside.address, project: "web-app" });
		mesh.advance(1000);
		const next = await mesh.open(devices.bob, { opened: true });
		expect((await next.next("offer")).delivery).toBe(sent.id);
	});

	test("goes to a later conversation on the only machine there is", async () => {
		const sender = await mesh.open(devices.alice);
		const sent = await sender.say({ to: "alice@web-app", project: "web-app" });
		sender.write({ t: "bye" });
		await sender.closed;
		mesh.advance(1000);
		expect((await (await mesh.open(devices.alice, { opened: true })).next("offer")).delivery).toBe(sent.id);
	});

	test("may still go to a conversation that was already open beside the one that wrote it", async () => {
		const sender = await mesh.open(devices.bob);
		const beside = await mesh.open(devices.bob);
		mesh.advance(1000);
		const sent = await sender.say(toOwn);
		expect((await beside.next("offer")).delivery).toBe(sent.id);
	});
});

describe("anyone", () => {
	test("picks a person who is not the sender: same issue, then fewest questions today", async () => {
		const bob = await mesh.open(devices.bob);
		const own = await mesh.open(devices.desk);
		const carol = await mesh.open(devices.carol);
		await status(bob, 1);
		await status(carol, 100);
		// Bob typed last and has had no question yet; his own other conversation is not asked.
		const fromBob = await own.say(askApi);
		expect((await carol.drain("offer")).map(o => o.delivery)).toEqual([fromBob.id]);
		expect(await bob.drain("offer")).toEqual([]);

		const sender = await alice();
		const first = await sender.say(askApi);
		expect((await bob.drain("offer")).map(o => o.delivery)).toEqual([first.id]);

		await status(carol, 500, 4);
		sender.write({ t: "status", state: "idle", issue: issue("github.com/acme/api", 4) });
		await sender.sync();
		const second = await (await mesh.open(devices.alice, { projects: ["web-app", "api"] })).say(askApi);
		expect(second.state).toBe("offered");
	});

	test("the only member may be asked from their own other conversation", async () => {
		await mesh.admin({ cmd: "member-remove", name: "bob", projects: ["api"] });
		const one = await mesh.open(devices.carol);
		const two = await mesh.open(devices.carol);
		const sent = await one.say(askApi);
		expect((await two.drain("offer")).map(o => o.delivery)).toEqual([sent.id]);
	});

	test("stays stored until a member arrives, even one of several", async () => {
		const sender = await alice();
		const sent = await sender.say(askApi);
		expect(sent.state).toBe("pending");
		const carol = await mesh.open(devices.carol);
		expect((await carol.next("offer")).delivery).toBe(sent.id);
	});

	test("one open question per project and conversation, three in all; a reply or expiry closes it", async () => {
		for (const name of ["docs", "ops", "lib"]) {
			await mesh.admin({ cmd: "project-add", name, remotes: [`https://github.com/acme/${name}`], hidden: false });
		}
		const bob = await mesh.open(devices.bob);
		const sender = await alice();
		const ask = (project: string) => sender.say({ to: `anyone@${project}`, project });
		const first = await ask("api");
		expect(first.error).toBeUndefined();
		expect((await ask("api")).error).toBe("question_open");
		expect((await ask("docs")).error).toBeUndefined();
		expect((await ask("ops")).error).toBeUndefined();
		expect((await ask("lib")).error).toBe("question_open");

		const grant = await bob.accept(first.id);
		const reply = { to: sender.address, project: grant.envelope.sender.project, reply_to: first.id };
		await bob.say({ ...reply, kind: "progress" });
		expect((await ask("api")).error).toBe("question_open");
		expect((await bob.say(reply)).error).toBeUndefined();
		expect((await ask("api")).error).toBeUndefined();
		expect((await ask("lib")).error).toBe("question_open");
		mesh.advance(24 * HOUR);
		expect((await ask("lib")).error).toBeUndefined();
	});
});

describe("what an address may reach", () => {
	test("unknown, hidden and forbidden addresses are all not_found", async () => {
		const sender = await alice();
		const carol = await mesh.open(devices.carol, { projects: ["api", "secret"] });
		const tries = [
			{ to: "anyone@nothing", project: "nothing" },
			{ to: "anyone@secret", project: "secret" },
			{ to: "carol@secret", project: "secret" },
			{ to: "carol@api", project: "api" },
			{ to: "carol@web-app", project: "web-app" },
			{ to: "dave@web-app", project: "web-app" },
			{ to: carol.address, project: "api" },
			{ to: "carol@laptop.99", project: "api" },
		];
		for (const draft of tries) expect((await sender.say(draft)).error).toBe("not_found");
		expect((await carol.say({ to: "anyone@secret", project: "secret" })).error).toBeUndefined();
	});

	test("the catalog and welcome show the directory but no hidden project to outsiders", async () => {
		const sender = await mesh.open(devices.alice, { projects: ["secret", "api", "web-app"] });
		expect(sender.welcome).toMatchObject({ joined: ["web-app"], visiting: ["api"] });
		const catalog = await sender.next("catalog");
		expect(JSON.parse(catalog.payload).projects.map((p: { name: string }) => p.name)).toEqual(["api", "web-app"]);
		await mesh.admin({ cmd: "member-add", name: "alice", projects: ["secret"] });
		expect((await sender.next("welcome")).joined).toEqual(["secret", "web-app"]);
		expect(JSON.parse((await sender.next("catalog")).payload).projects).toHaveLength(3);
	});

	test("somebody who shares no project may only answer the open question they were asked", async () => {
		const sender = await mesh.open(devices.carol, { projects: ["api", "secret"] });
		const stranger = await alice();
		const question = await stranger.say(askApi);
		const grant = await sender.accept(question.id);
		const reply = { to: stranger.address, project: grant.envelope.sender.project, reply_to: question.id };
		expect((await sender.say({ ...reply, reply_to: undefined })).error).toBe("not_found");
		expect((await sender.say({ ...reply, kind: "progress" })).error).toBeUndefined();
		expect((await sender.say(reply)).error).toBeUndefined();
		// Answered: the question was the only reason she might write.
		expect((await sender.say(reply)).error).toBe("not_found");
		expect((await stranger.say({ to: sender.address, project: "web-app" })).error).toBe("not_found");

		const later = await stranger.say(askApi);
		await sender.accept(later.id);
		mesh.advance(MESSAGE_TTL_MS);
		expect((await sender.say({ ...reply, reply_to: later.id })).error).toBe("not_found");
	});

	test("being taken off a project ends the right to write back, and to answer for it", async () => {
		const bob = await mesh.open(devices.bob, { projects: ["web-app", "api"] });
		const colleague = await alice();
		const asked = await colleague.say(askApi);
		await bob.accept(asked.id);
		const hello = await colleague.say({ to: "bob@web-app", project: "web-app" });
		await bob.accept(hello.id);
		const back = { to: colleague.address, project: "web-app" };
		expect((await bob.say(back)).error).toBeUndefined();

		// Off web-app he shares nothing with her, but still sits on api, which she asked.
		await mesh.admin({ cmd: "member-remove", name: "bob", projects: ["web-app"] });
		expect((await bob.say(back)).error).toBe("not_found");
		expect((await bob.say({ ...back, project: "api" })).error).toBe("not_found");
		await mesh.admin({ cmd: "member-remove", name: "bob", projects: ["api"] });
		expect((await bob.say({ ...back, project: "api", reply_to: asked.id })).error).toBe("not_found");
	});
});

describe("mail for one conversation", () => {
	let sender: Peer;
	let target: Peer;
	const toTarget = () => ({ to: target.address, project: "web-app" });
	beforeEach(async () => {
		sender = await alice();
		target = await mesh.open(devices.bob);
	});

	test("goes to the person's next conversation once that one has retired", async () => {
		target.write({ t: "retire" });
		await target.closed;
		const sent = await sender.say(toTarget());
		expect(sent.state).toBe("pending");
		const next = await mesh.open(devices.bob, { opened: true });
		expect((await next.next("offer")).delivery).toBe(sent.id);
		expect(next.address).not.toBe(target.address);
	});

	test("moves to no conversation that was open before the connection was lost", async () => {
		const older = await mesh.open(devices.desk);
		mesh.advance(1000);
		await target.close();
		const sent = await sender.say(toTarget());
		mesh.advance(GRACE_MS + RELAY_WARMUP_MS);
		expect(await older.drain("offer")).toEqual([]);
		const newer = await mesh.open(devices.desk, { opened: true });
		expect((await newer.next("offer")).delivery).toBe(sent.id);
	});

	test("goes to one opened within the grace period, such as after a crash, only when that period ends", async () => {
		mesh.advance(RELAY_WARMUP_MS);
		await target.close();
		const sent = await sender.say(toTarget());
		mesh.advance(2000);
		const reopened = await mesh.open(devices.bob, { opened: true });
		mesh.advance(GRACE_MS - 2001);
		expect(await reopened.drain("offer")).toEqual([]);
		mesh.advance(1);
		expect((await reopened.next("offer")).delivery).toBe(sent.id);
	});

	test("stays with a conversation that resumes within the grace period, though another was opened meanwhile", async () => {
		mesh.advance(RELAY_WARMUP_MS);
		await target.close();
		const sent = await sender.say(toTarget());
		const beside = await mesh.open(devices.bob, { opened: true });
		mesh.advance(GRACE_MS - 1);
		const back = await mesh.reopen(target, { opened: true });
		expect((await back.next("offer")).delivery).toBe(sent.id);
		expect(await beside.drain("offer")).toEqual([]);
	});

	test("held for one that crashed, it is brought in by a prompt in the one opened in its place", async () => {
		mesh.advance(RELAY_WARMUP_MS);
		const sent = await sender.say(toTarget());
		await target.ack(sent.id, (await target.next("offer")).attempt, "held", "waiting");
		await target.close();
		mesh.advance(1000);
		const reopened = await mesh.open(devices.bob, { opened: true });
		expect((await reopened.drain("waiting")).at(-1)?.count).toBe(0);
		mesh.advance(GRACE_MS);
		expect((await reopened.drain("waiting")).at(-1)?.count).toBe(1);
		reopened.write({ t: "take_held", max_bytes: 65_536 });
		expect((await reopened.next("grant")).delivery).toBe(sent.id);
	});

	test("waits through a relay restart for the conversation to come back", async () => {
		const sent = await sender.say(toTarget());
		await target.next("offer");
		await mesh.restart();
		const other = await mesh.open(devices.desk, { opened: true });
		mesh.advance(RELAY_WARMUP_MS - 1);
		expect(await other.drain("offer")).toEqual([]);
		const back = await mesh.reopen(target);
		expect((await back.next("offer")).delivery).toBe(sent.id);
		expect(back.address).toBe(target.address);
	});
});

describe("presence", () => {
	const bobs = (frame: RelayFrameOf<"presence">) => frame.peers.find(p => p.member === "bob")?.conversations ?? [];

	test("what a conversation works on goes to its own person's others only, for the project's repositories, until it ends", async () => {
		const [watcher, bob, own] = [await alice(), await mesh.open(devices.bob), await mesh.open(devices.desk)];
		// Bob is on another project too, which does not have this repository.
		const lists = async (peer: Peer) => (await peer.drain("presence")).filter(frame => frame.project === "web-app");
		const latest = async (peer: Peer) => bobs((await lists(peer)).at(-1)!).find(c => c.address === bob.address);
		await Promise.all([watcher, own].map(peer => peer.drain("presence")));
		const item = { repo: "github.com/acme/web-app", claimed: true, since_s: 60, issue: 12, paths: ["src/api", "."] };
		const say = async (work: object[] | undefined, state = "idle") => {
			bob.write({ t: "status", state, work } as ClientFrame);
			await bob.sync();
			mesh.advance(PRESENCE_MS);
		};
		await say([item, { ...item, repo: "github.com/evil/other" }]);
		expect(await latest(own)).toMatchObject({ work: [{ ...item, since_s: 61 }], idle_s: 1 });
		expect(JSON.stringify(await watcher.drain("presence"))).not.toMatch(/src\/api|"work"|idle_s/);
		// The same again, only older, is no news; that it is over is.
		await say([{ ...item, since_s: 75 }]);
		expect(await own.drain("presence")).toEqual([]);
		await say(undefined);
		expect((await latest(own))?.work).toBeUndefined();

		await say([item]);
		await own.drain("presence");
		await bob.close();
		mesh.advance(GRACE_MS + PRESENCE_MS);
		expect(await latest(own)).toBeUndefined();
	});

	test("a file that is changed again every minute is told again each time its age is five minutes off, and not in between", async () => {
		const [bob, own] = [await mesh.open(devices.bob), await mesh.open(devices.desk)];
		await own.drain("presence");
		const told: number[] = [];
		for (let minute = 0; minute <= 12; minute++) {
			bob.write({ t: "status", state: "busy", work: [{ repo: "github.com/acme/web-app", claimed: false, since_s: 0, paths: ["src/api.ts"] }] } as ClientFrame);
			await bob.sync();
			mesh.advance(MINUTE);
			const last = (await own.drain("presence")).filter(frame => frame.project === "web-app").at(-1);
			if (!last) continue;
			told.push(minute);
			expect(bobs(last)[0].work![0].since_s).toBeLessThanOrEqual(60);
		}
		expect(told).toEqual([0, 5, 10]);
	});

	test("lists absent members empty, shows a lost connection as away for its grace period and drops a goodbye at once", async () => {
		const watcher = await alice();
		const first = await watcher.next("presence");
		expect(first.peers.map(p => [p.member, p.conversations.length])).toEqual([["alice", 1], ["bob", 0]]);
		mesh.advance(1000);
		const bob = await mesh.open(devices.bob);
		const other = await mesh.open(devices.desk);
		mesh.advance(1000);
		await watcher.drain("presence");

		await bob.close();
		mesh.advance(1000);
		expect(bobs((await watcher.drain("presence")).at(-1)!).map(c => [c.address, c.state])).toEqual([
			[bob.address, "away"],
			[other.address, "idle"],
		]);
		mesh.advance(GRACE_MS - 1001);
		expect(await watcher.drain("presence")).toEqual([]);
		mesh.advance(1);
		expect(bobs((await watcher.drain("presence")).at(-1)!).map(c => c.address)).toEqual([other.address]);

		mesh.time += 1000;
		other.write({ t: "bye" });
		await other.closed;
		expect(bobs((await watcher.drain("presence")).at(-1)!)).toEqual([]);
	});

	test("changes are coalesced to one a second, and carry only listed issues", async () => {
		const watcher = await alice();
		const bob = await mesh.open(devices.bob);
		mesh.advance(1000);
		await watcher.drain("presence");
		mesh.time += 1000;
		bob.write({ t: "status", state: "busy", branch: "fix/one", issue: issue("github.com/acme/web-app", 3) });
		bob.write({ t: "status", state: "busy", branch: "fix/two", issue: issue("github.com/evil/other", 3) });
		await bob.sync();
		const now = await watcher.drain("presence");
		expect(now.map(f => bobs(f)[0])).toEqual([{ address: bob.address, state: "busy", branch: "fix/one", issue: issue("github.com/acme/web-app", 3) }]);
		mesh.advance(1000);
		expect((await watcher.drain("presence")).map(f => bobs(f)[0])).toEqual([{ address: bob.address, state: "busy", branch: "fix/two" }]);
	});
});
