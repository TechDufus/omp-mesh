/** The OpenAPI file and the reference page, both made from the table. Their test holds the files to this. */
import type { Schema } from "./check";
import { API_BASE } from "./client";
import { type Level, OPERATION_IDS, type Operation, operations, pathFields } from "./operations";
import { PROBLEMS } from "./problems";
import * as types from "./types";
import type { Shape } from "./check";

const WHO: Record<Level, string> = { anyone: "anyone", member: "member", admin: "admin", owner: "owner" };

const all = (): [id: string, op: Operation<Shape, unknown>][] => OPERATION_IDS.map(id => [id, operations[id]]);

/** Fields that travel in a header. */
const headerFields = (op: Operation<Shape, unknown>): string[] => [...(op.versioned ? ["version"] : []), ...(op.creates ? ["id"] : [])];

const properties = (schema: Schema): [string, Schema][] => Object.entries((schema.properties ?? {}) as Record<string, Schema>);
const required = (schema: Schema): readonly string[] => (schema.required ?? []) as string[];

/** The fields that go in the query or the body: what neither the path nor a header carries. */
function rest(op: Operation<Shape, unknown>): { fields: [string, Schema][]; required: string[] } {
	const elsewhere = new Set([...pathFields(op.path), ...headerFields(op)]);
	const schema = op.input.schema;
	return { fields: properties(schema).filter(([name]) => !elsewhere.has(name)), required: required(schema).filter(name => !elsewhere.has(name)) };
}

const hasQuery = (op: Operation<Shape, unknown>): boolean => op.method === "GET" || op.method === "DELETE";

export function openapi(): object {
	const paths: Record<string, Record<string, object>> = {};
	for (const [id, op] of all()) {
		const inPath = new Set(pathFields(op.path));
		const { fields, required: needed } = rest(op);
		const parameters: object[] = properties(op.input.schema)
			.filter(([name]) => inPath.has(name))
			.map(([name, schema]) => ({ name, in: "path", required: true, schema }));
		if (hasQuery(op)) for (const [name, schema] of fields) parameters.push({ name, in: "query", required: needed.includes(name), schema });
		if (op.versioned) parameters.push({ name: "If-Match", in: "header", required: true, schema: { type: "string" }, description: "The version you saw, quoted." });
		if (op.creates) parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: types.id.schema, description: "A new UUID; it becomes the new thing's id." });
		const body = !hasQuery(op) && fields.length > 0;
		const item = (paths[op.path] ??= {});
		item[op.method.toLowerCase()] = {
			operationId: id,
			summary: op.about,
			"x-role": op.role,
			...(op.scope && { "x-scope": op.scope }),
			...(op.target && { "x-target": op.target }),
			...(op.fresh && { "x-fresh-sign-in": op.fresh }),
			security: op.role === "anyone" ? [] : op.scope ? [{ session: [] }, { key: [] }] : [{ session: [] }],
			...(parameters.length > 0 && { parameters }),
			...(body && {
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: { type: "object", properties: Object.fromEntries(fields), ...(needed.length && { required: needed }), additionalProperties: false },
						},
					},
				},
			}),
			responses: {
				200: {
					description: "Done",
					content: op.lines
						? { "application/x-ndjson": { schema: op.output.schema } }
						: { "application/json": { schema: op.output.schema }, ...(op.csv && { "text/csv": { schema: { type: "string" } } }) },
				},
				default: { $ref: "#/components/responses/Problem" },
			},
		};
	}
	return {
		openapi: "3.1.0",
		info: { title: "omp-mesh relay", version: "1", description: "Who is on what. No operation returns the text of a message." },
		servers: [{ url: API_BASE }],
		paths,
		components: {
			securitySchemes: {
				session: { type: "apiKey", in: "cookie", name: "__Host-mesh_session_{relay}", description: "`{relay}` is the first eight characters of the relay's key." },
				key: { type: "http", scheme: "bearer", description: "A service key, `ompm_sk_…`." },
			},
			responses: {
				Problem: {
					description: "RFC 9457",
					content: {
						"application/problem+json": {
							schema: {
								type: "object",
								properties: { type: { type: "string" }, title: { type: "string" }, status: { type: "integer" }, code: { type: "string", enum: Object.keys(PROBLEMS) }, detail: { type: "string" } },
								required: ["type", "title", "status", "code", "detail"],
							},
						},
					},
				},
			},
		},
	};
}

/** Types used in more than one place are written once and then by name. */
const NAMED = new Map<Schema, string>(
	(
		[
			["Ref", types.ref],
			["Reason", types.reason],
			["GithubAccount", types.githubAccount],
			["Invitation", types.invitation],
			["Person", types.person],
			["PersonRef", types.personRef],
			["PersonDetail", types.personDetail],
			["Conversation", types.conversation],
			["Machine", types.machine],
			["Team", types.team],
			["TeamDetail", types.teamDetail],
			["Project", types.project],
			["Delivery", types.delivery],
			["ServiceKey", types.serviceKey],
			["AuditEntry", types.auditEntry],
			["Health", types.health],
			["Settings", types.settings],
			["Numbers", types.numbers],
			["MetricsDay", types.metricsDay],
			["ModelNumbers", types.modelNumbers],
			["ModelDay", types.modelDay],
			["KindCount", types.kindCount],
			["ProjectNumbers", types.projectNumbers],
			["ReplyBucket", types.replyBucket],
			["Exchanged", types.exchanged],
			["MachineNumbers", types.machineNumbers],
			["MetricsReport", types.metricsReport],
			["MetricsRow", types.metricsRow],
			["MetricsTable", types.metricsTable],
			["Backup", types.backup],
			["Me", types.me],
		] as const
	).map(([name, check]) => [check.schema, name]),
);

function shape(schema: Schema, named = true): string {
	const name = named ? NAMED.get(schema) : undefined;
	if (name) return name;
	if (schema.enum) return (schema.enum as unknown[]).map(value => JSON.stringify(value)).join(" | ");
	if (schema.type === "array") return `[${shape(schema.items as Schema)}]`;
	if (schema.type === "object") {
		const needed = required(schema);
		return `{${properties(schema)
			.map(([field, inner]) => `${field}${needed.includes(field) ? "" : "?"}: ${shape(inner)}`)
			.join(", ")}}`;
	}
	if (schema.format === "uuid") return "uuid";
	return String(schema.type);
}

const code = (text: string): string => `\`${text.replaceAll("|", "\\|")}\``;

export function page(): string {
	const lines = [
		"# API reference",
		"",
		"Generated from the table in `packages/api/src/operations.ts` by `bun packages/api/generate.ts`; do not edit. The same operations in OpenAPI form are in [`packages/api/openapi.json`](../packages/api/openapi.json).",
		"",
		`Everything is under \`${API_BASE}\`, in JSON. No operation returns the text of a message.`,
		"",
		"- **Who.** A browser signed in with the link of `omp-mesh-relay console`, or `Authorization: Bearer ompm_sk_…` with a service key. A change made with the cookie must carry the `Origin` of the relay's `--public-url` or of its own machine.",
		"- **Roles.** `member`, `admin`, `owner`; each may do what those before it may. A service key needs the scope named, ranks below an admin and may never act on an admin or owner. **On** says whom an operation is done to: an admin or owner is changed only by an owner or themselves.",
		"- **Fresh.** Marked operations need a sign-in younger than 15 minutes.",
		"- **Versions.** A change marked `If-Match` names the version it saw, quoted, and fails if somebody was faster.",
		"- **Repeats.** A new thing takes its id from the `Idempotency-Key` header. A repeat returns the same thing, without its secret; the same id for something else is refused.",
		"- **The command line** runs any of these as `omp-mesh-relay api <operation> '<input>'`.",
		"- **Numbers.** `from` and `to` are dates in the relay's time zone, both included; left out, `to` is today and `from` is `days` before it, 7 unless said. `previous` is as many days right before, summed in `before`. Days older than 13 months are kept as months, so a range that reaches into them starts with a whole one. With `format=csv` the answer is a CSV table with the JSON's names as columns; `group_by` says what a report's rows are.",
		"- **Whose numbers.** Whoever is no admin sees only their own, with `me.metrics`. Everyone's, a team's, a project's and another person's are for admins and for service keys with `metrics:read`.",
		"- **Only sums.** With `metrics: \"groups\"` nothing is recorded per person, and everyone, a team or a project of fewer than five people shows nothing, to admins either (`too_few_people`). That does not hide a person from an admin who looks: a day on which only one of a group was at work is that person's, two groups one person apart differ by their numbers, and a team or project that has grown to five also shows what was recorded while it was smaller.",
		"",
		"## Operations",
	];
	let group = "";
	for (const [id, op] of all()) {
		const next = id.split(".")[0];
		if (next !== group) {
			group = next;
			lines.push("", `### ${group}`);
		}
		const notes = [
			`who: ${WHO[op.role]}`,
			...(op.scope ? [`key: ${code(op.scope)}`] : []),
			...(op.target ? [`on: ${op.target === "person" ? "the person" : op.target === "machine" ? "the machine's person" : "the key's maker"}`] : []),
			...(op.fresh ? [op.fresh === true ? "fresh sign-in" : "fresh sign-in when it gives more"] : []),
			...(op.versioned ? ["`If-Match`"] : []),
			...(op.creates ? ["`Idempotency-Key`"] : []),
		];
		const { fields, required: needed } = rest(op);
		const input = fields.map(([field, schema]) => code(`${field}${needed.includes(field) ? "" : "?"}: ${shape(schema)}`)).join(", ");
		lines.push("", `#### ${id}`, "", `${code(`${op.method} ${op.path}`)} — ${op.about}`, "", `${notes.join("; ")}.`);
		if (input) lines.push("", `${hasQuery(op) ? "Query" : "Body"}: ${input}`);
		lines.push("", `Returns: ${op.lines ? "one JSON object per line" : code(shape(op.output.schema))}`);
	}
	lines.push("", "## Types", "");
	for (const [schema, name] of NAMED) lines.push(`- **${name}** ${code(shape(schema, false))}`);
	lines.push("", "## Errors", "", "RFC 9457 `application/problem+json` with `type`, `title`, `status`, `code` and `detail`, which says what happened and what to do.", "", "| `code` | Status | Meaning |", "|---|---|---|");
	for (const [name, { status, title }] of Object.entries(PROBLEMS)) lines.push(`| ${code(name)} | ${status} | ${title} |`);
	return `${lines.join("\n")}\n`;
}
