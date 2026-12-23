/** The committed OpenAPI file and reference page are what the table makes; the typed client speaks it. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, createClient } from "../src";
import { openapi, page } from "../src/reference";

const root = join(import.meta.dir, "../../..");

test("openapi.json and docs/api.md are up to date; else run `bun packages/api/generate.ts`", () => {
	expect(JSON.parse(readFileSync(join(root, "packages/api/openapi.json"), "utf8"))).toEqual(openapi() as Record<string, unknown>);
	expect(readFileSync(join(root, "docs/api.md"), "utf8")).toBe(page());
});

test("the client puts each field where the relay reads it, and throws the problem it is answered with", async () => {
	const sent: { url: string; init: RequestInit }[] = [];
	const call = createClient({
		fetch: async (url, init) => {
			sent.push({ url, init });
			return sent.length < 3
				? Response.json({})
				: new Response(JSON.stringify({ code: "version_mismatch", detail: "read it again" }), { status: 412 });
		},
	});
	const id = "0f9e6e2a-4b7d-4c61-9a7e-000000000001";
	await call("teams.create", { id, name: "platform" });
	await call("projects.removeRepository", { project: id, repository: "github.com/acme/web-app", version: 2 });
	const failed = call("teams.delete", { team: id, version: 3 });

	expect(sent[0]).toMatchObject({ url: "/api/v1/teams", init: { method: "POST", headers: { "idempotency-key": id }, body: '{"name":"platform"}' } });
	expect(sent[1].url).toBe(`/api/v1/projects/${id}/repositories?repository=github.com%2Facme%2Fweb-app`);
	await expect(failed).rejects.toBeInstanceOf(ApiError);
	await expect(failed).rejects.toMatchObject({ code: "version_mismatch", status: 412, message: "read it again" });
	expect(sent[2].init).toMatchObject({ method: "DELETE", headers: { "if-match": '"3"' } });
});
