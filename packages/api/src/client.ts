/** `call(id, input)` for every operation of the table. Cookies go along on the same origin; nothing is stored here. */
import { type Input, operations, type Operation, type OperationId, type Output, pathFields } from "./operations";
import { type Problem, ApiError } from "./problems";
import type { Shape } from "./check";

export const API_BASE = "/api/v1";

/** Names the person a page shows, so that the relay refuses a request made with somebody else's session. */
export const PERSON_HEADER = "x-mesh-person";

export interface ClientOptions {
	/** Where the API is; the default is the page's own origin. */
	base?: string;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	/** Added to every request, such as `authorization` for a service key. */
	headers?: Record<string, string>;
	/** The id of the person the page shows, asked before each request; see `PERSON_HEADER`. */
	person?: () => string | undefined;
}

export interface CallOptions {
	signal?: AbortSignal;
}

export type Call = <K extends OperationId>(id: K, input: Input<K>, options?: CallOptions) => Promise<Output<K>>;

/** Where a `GET` or `DELETE` operation is, query included: what a download link points at, such as a CSV table. */
export function hrefOf<K extends OperationId>(id: K, input: Input<K>): string {
	const op: Operation<Shape, unknown> = operations[id];
	const { path, rest } = fill(op, input);
	const query = new URLSearchParams();
	for (const [name, value] of rest) if (value !== undefined) query.append(name, String(value));
	return `${API_BASE}${path}${query.size > 0 ? `?${query}` : ""}`;
}

/** The path with its fields filled in, and the fields left over. */
function fill(op: Operation<Shape, unknown>, input: object): { path: string; rest: Map<string, unknown> } {
	const rest = new Map<string, unknown>(Object.entries(input));
	let path = op.path;
	for (const field of pathFields(op.path)) {
		path = path.replace(`{${field}}`, encodeURIComponent(String(rest.get(field))));
		rest.delete(field);
	}
	return { path, rest };
}

export function createClient({ base = "", fetch: send = globalThis.fetch, headers = {}, person }: ClientOptions = {}): Call {
	return async <K extends OperationId>(id: K, input: Input<K>, options?: CallOptions): Promise<Output<K>> => {
		const op: Operation<Shape, unknown> = operations[id];
		const filled = fill(op, input);
		const { rest } = filled;
		let { path } = filled;
		const request: Record<string, string> = { accept: op.lines ? "application/x-ndjson" : "application/json", ...headers };
		const shown = person?.();
		if (shown !== undefined) request[PERSON_HEADER] = shown;
		if (op.versioned) {
			request["if-match"] = `"${rest.get("version")}"`;
			rest.delete("version");
		}
		if (op.creates) {
			request["idempotency-key"] = String(rest.get("id"));
			rest.delete("id");
		}
		let body: string | undefined;
		if (op.method === "GET" || op.method === "DELETE") {
			const query = new URLSearchParams();
			for (const [name, value] of rest) if (value !== undefined) query.append(name, String(value));
			if (query.size > 0) path += `?${query}`;
		} else {
			body = JSON.stringify(Object.fromEntries(rest));
			request["content-type"] = "application/json";
		}
		const response = await send(`${base}${API_BASE}${path}`, { method: op.method, headers: request, body, credentials: "same-origin", signal: options?.signal });
		if (!response.ok) {
			const problem = (await response.json().catch(() => ({}))) as Partial<Problem>;
			throw new ApiError(problem.code ?? "internal", problem.detail ?? `the relay answered ${response.status}`, response.status);
		}
		// The table's output is what the relay checks every answer against, so it is not checked twice.
		return (op.lines ? await response.text() : await response.json()) as Output<K>;
	};
}

export const call: Call = createClient();
