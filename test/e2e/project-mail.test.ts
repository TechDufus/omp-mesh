/** The installed extension's ordinary enrollment and write path, with separate member and machine state. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "../harness/omp";
import { command, connected, heard, lists, peerMessages, reading, WEB_APP, World, write } from "./world";

let world: World;
beforeAll(async () => { world = await World.create({ here: true }); });
afterAll(() => world?.close());

test("a team grant alone enables sealed individual mail, including a vouched second machine, until the last grant is removed", async () => {
	const relay = await world.relay();
	await relay.admin("project", "add", "web-app", WEB_APP);
	await relay.admin("member", "add", "alice", "--project", "web-app");
	await relay.admin("member", "add", "bob");
	await relay.admin("team", "add", "review", "--member", "bob", "--project", "web-app");
	const join = async (machine: string, code: string) => {
		const dir = await world.checkout(machine, "web-app", WEB_APP);
		const omp = await world.omp(machine, dir);
		await command(omp, `/mesh connect ${code} as ${machine}`);
		return { omp, dir, address: await connected(omp) };
	};
	const alice = await join("desk", await relay.invite("alice"));
	const bob = await join("home", await relay.invite("bob"));
	await lists(alice.omp, bob.address);
	const start = bob.omp.frames.length;
	const first = await write(alice.omp, "bob@web-app", "SIDEQ migration ready? FIRST-MARK");
	expect(first.isError).toBe(false);
	await until("a direct reply from the other account", () => peerMessages(alice.omp, "SIDE-ANSWER") === 1 || undefined);
	expect(peerMessages(bob.omp, "FIRST-MARK")).toBe(1);
	expect(reading(bob.omp, 0, "FIRST-MARK").withTools.length).toBeGreaterThan(0);
	expect(reading(bob.omp, 0, "FIRST-MARK").without).toHaveLength(0);
	expect(bob.omp.frames.slice(start).some(f => f.type === "extension_ui_request" && f.method === "confirm")).toBe(false);
	expect(relay.mail().join("\n")).not.toMatch(/FIRST-MARK|SIDE-ANSWER/);

	const code = /ompm1:\S+/.exec(await command(bob.omp, "/mesh connect"))?.[0];
	if (!code) throw new Error("the first machine could not enroll another");
	const laptop = await join("portable", code);
	await lists(alice.omp, laptop.address);
	await lists(laptop.omp, bob.address);
	const roster = await laptop.omp.tool("read", { path: "agent://peers" });
	expect(roster.text).toContain(alice.address);
	expect(roster.text).toContain(bob.address);
	const busy = laptop.omp.turn([["bash", { command: "for i in {1..200}; do test -f release-turn && exit 0; sleep 0.1; done; exit 1" }]]);
	await busy.started("bash");
	try {
		expect((await write(alice.omp, laptop.address, "EXACT-MARK")).isError).toBe(false);
		expect(relay.mail().at(-1)).toContain(`${laptop.address}  message  pending`);
		expect(heard(laptop.omp)).not.toContain("EXACT-MARK");
	} finally {
		await Bun.write(`${laptop.dir}/release-turn`, "");
	}
	await busy.done();
	await until("the exact conversation to wake after its turn", () => peerMessages(laptop.omp, "EXACT-MARK") === 1 || undefined);
	expect(heard(bob.omp)).not.toContain("EXACT-MARK");
	expect(heard(laptop.omp)).not.toContain("FIRST-MARK");

	await relay.admin("member", "add", "bob", "--project", "web-app");
	await relay.admin("team", "remove", "review", "--member", "bob");
	await Promise.all([laptop.omp.close(), bob.omp.close()]);
	await until("no recipient online", async () => !/^    bob@\S+  (idle|busy)/m.test(await command(alice.omp, "/mesh")) || undefined);
	expect((await write(alice.omp, "bob@web-app", "OFFLINE-MARK")).isError).toBe(false);
	const back = await world.omp("portable", laptop.dir);
	const address = await connected(back);
	await until("stored mail to wake one of the verified devices", () => peerMessages(back, "OFFLINE-MARK") === 1 || undefined);
	await relay.admin("member", "remove", "bob", "--project", "web-app");
	await until("the last grant to disappear from the roster", async () => !(await command(alice.omp, "/mesh")).includes(`    ${address}`) || undefined);
	for (const target of [address, "bob@web-app"]) expect((await write(alice.omp, target, "AFTER-REVOKE")).isError).toBe(true);
	expect(heard(back)).not.toContain("AFTER-REVOKE");
}, 120_000);
