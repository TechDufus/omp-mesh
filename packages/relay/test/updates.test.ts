import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { createClient } from "@omp-mesh/api";
import { Mesh } from "./harness";

let releaseServer: Server<undefined> | undefined;
let mesh: Mesh | undefined;

afterEach(async () => {
	await mesh?.stop();
	mesh = undefined;
	await releaseServer?.stop(true);
	releaseServer = undefined;
});

function startReleaseServer(handler: (req: Request) => Response | Promise<Response>): string {
	releaseServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	return `http://127.0.0.1:${releaseServer.port}/releases/latest`;
}

describe("relay update checks", () => {
	test("discovers a newer vX.Y.Z release, strips untrusted fields, logs once, uses ETag, and notifies owners only", async () => {
		let hits = 0;
		let sawIfNoneMatch: string | undefined;
		let body: object = {
			tag_name: "v0.6.0",
			name: "UNTRUSTED RELEASE TITLE",
			body: "UNTRUSTED MARKDOWN BODY",
			html_url: "https://evil.example.org/phish",
			published_at: "2026-12-28T12:00:00Z",
		};
		const updateUrl = startReleaseServer(req => {
			hits++;
			sawIfNoneMatch = req.headers.get("if-none-match") ?? undefined;
			if (sawIfNoneMatch === '"etag-060"') return new Response(null, { status: 304 });
			return Response.json(body, { headers: { etag: '"etag-060"' } });
		});

		mesh = new Mesh();
		mesh.updateUrl = updateUrl;
		mesh.noUpdateCheck = false;
		mesh.updateVersion = "0.5.1";
		mesh.updateRevision = "abcdef123456";
		mesh.installMode = "container";
		await mesh.boot();
		await mesh.admin({ cmd: "project-add", name: "web-app", remotes: ["https://github.com/acme/web-app"], hidden: false });
		await mesh.admin({ cmd: "member-add", name: "alice", projects: ["web-app"] });
		await mesh.admin({ cmd: "member-role", name: "alice", role: "owner" });
		await mesh.admin({ cmd: "member-add", name: "bob", projects: ["web-app"] });

		const ownerDevice = await mesh.device("alice");
		const memberDevice = await mesh.device("bob");
		const ownerConn = await mesh.open(ownerDevice, { projects: ["web-app"] });
		const memberConn = await mesh.open(memberDevice, { projects: ["web-app"] });

		// Initial welcome has no update before the first check runs.
		expect(ownerConn.welcome.relay_update).toBeUndefined();
		expect(memberConn.welcome.relay_update).toBeUndefined();

		const base = mesh.relay.url.replace(/^ws/, "http");
		const link = await mesh.admin({ cmd: "console", name: "alice" });
		expect(link.ok && link.message).toBeTruthy();
		const token = link.ok ? link.message!.split("#link=")[1]?.trim() : "";
		const open = await fetch(`${base}/api/v1/session`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ token }) });
		const cookie = open.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const api = createClient({ base, headers: { cookie, origin: base } });

		const checked = await api("health.checkUpdate", {});
		expect(checked.version).toBe("0.5.1");
		expect(checked.revision).toBe("abcdef123456");
		expect(checked.update).toMatchObject({
			enabled: true,
			install: "container",
			latest: "0.6.0",
			available: true,
			published_at: Date.parse("2026-12-28T12:00:00Z"),
		});
		expect(JSON.stringify(checked)).not.toContain("UNTRUSTED");
		expect(JSON.stringify(checked)).not.toContain("evil.example.org");

		// Live owner receives a fresh welcome with relay_update; regular member does not.
		const ownerUpdate = await ownerConn.next("welcome");
		expect(ownerUpdate.relay_update).toBe("0.6.0");
		await memberConn.sync();
		expect(memberConn.frames.filter(f => f.t === "welcome")).toEqual([]);

		// Status CLI includes the update notice.
		const status = await mesh.admin({ cmd: "status" });
		expect(status.ok && status.status?.update).toEqual({ current: "0.5.1", available: "0.6.0" });

		// Logged once, not repeated on a 304 check after cooldown.
		const logLines = () => mesh!.logged.filter(line => line.includes("a newer release of omp-mesh is available: v0.6.0"));
		expect(logLines()).toHaveLength(1);

		mesh.time += 120_000;
		const second = await api("health.checkUpdate", {});
		expect(hits).toBe(2);
		expect(sawIfNoneMatch).toBe('"etag-060"');
		expect(second.update.available).toBe(true);
		expect(logLines()).toHaveLength(1);

		// A new owner connection immediately receives relay_update on welcome.
		const ownerDevice2 = await mesh.device("alice", "desk");
		const ownerConn2 = await mesh.open(ownerDevice2, { projects: ["web-app"] });
		expect(ownerConn2.welcome.relay_update).toBe("0.6.0");

		// Invalid tag response records a safe error without crashing or overwriting latest.
		body = { tag_name: "not-a-semver-tag<script>alert(1)</script>" };
		mesh.time += 120_000;
		// Force a 200 by changing what the server answers.
		await releaseServer!.stop(true);
		const badUrl = startReleaseServer(() => Response.json(body));
		await mesh.relay.stop();
		mesh.updateUrl = badUrl;
		await mesh.boot();
		const link2 = await mesh.admin({ cmd: "console", name: "alice" });
		const token2 = link2.ok ? link2.message!.split("#link=")[1]?.trim() : "";
		const baseBad = mesh.relay.url.replace(/^ws/, "http");
		const open2 = await fetch(`${baseBad}/api/v1/session`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: baseBad },
			body: JSON.stringify({ token: token2 }),
		});
		const api2 = createClient({
			base: baseBad,
			headers: { cookie: open2.headers.get("set-cookie")?.split(";", 1)[0] ?? "", origin: baseBad },
		});
		const failed = await api2("health.checkUpdate", {});
		expect(failed.update.available).toBe(false);
		expect(failed.update.latest).toBeUndefined();
		expect(failed.update.problem).toBe("the latest release has no vX.Y.Z tag");
		expect(JSON.stringify(failed)).not.toContain("<script>");
	});

	test("honors --no-update-check and Settings check_updates toggle", async () => {
		let hits = 0;
		const updateUrl = startReleaseServer(() => {
			hits++;
			return Response.json({ tag_name: "v0.6.0" });
		});
		mesh = new Mesh();
		mesh.updateUrl = updateUrl;
		mesh.noUpdateCheck = true;
		mesh.updateVersion = "0.5.1";
		await mesh.boot();
		await mesh.admin({ cmd: "member-add", name: "alice", projects: [] });
		const link = await mesh.admin({ cmd: "console", name: "alice" });
		const base = mesh.relay.url.replace(/^ws/, "http");
		const token = link.ok ? link.message!.split("#link=")[1]?.trim() : "";
		const open = await fetch(`${base}/api/v1/session`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ token }) });
		const api = createClient({ base, headers: { cookie: open.headers.get("set-cookie")?.split(";", 1)[0] ?? "", origin: base } });

		mesh.advance(60_000);
		await Bun.sleep(20);
		expect(hits).toBe(0);
		const health = await api("health.get", {});
		expect(health.update).toMatchObject({ enabled: false, forced_off: true, available: false });
		await expect(api("health.checkUpdate", {})).rejects.toMatchObject({ code: "conflict" });

		// Restart with checks allowed, then disable via Settings.
		mesh.noUpdateCheck = false;
		await mesh.restart();
		const link2 = await mesh.admin({ cmd: "console", name: "alice" });
		const base2 = mesh.relay.url.replace(/^ws/, "http");
		const token2 = link2.ok ? link2.message!.split("#link=")[1]?.trim() : "";
		const open2 = await fetch(`${base2}/api/v1/session`, { method: "POST", headers: { "content-type": "application/json", origin: base2 }, body: JSON.stringify({ token: token2 }) });
		const api2 = createClient({ base: base2, headers: { cookie: open2.headers.get("set-cookie")?.split(";", 1)[0] ?? "", origin: base2 } });

		const current = await api2("settings.get", {});
		expect(current.check_updates).toBe(true);
		const updated = await api2("settings.update", { check_updates: false, version: current.version });
		expect(updated.check_updates).toBe(false);

		mesh.advance(60_000);
		await Bun.sleep(20);
		expect(hits).toBe(0);
		expect((await api2("health.get", {})).update.enabled).toBe(false);
	});
});
