/**
 * The calls the relay makes to GitHub, and nothing else it could. Endpoints and fields are those of
 * https://docs.github.com/en/rest, with the OAuth web flow and app manifests of
 * https://docs.github.com/en/apps.
 */
import { sign } from "node:crypto";
import { type Check, choice, type Infer, int, list, object, optional, text } from "@omp-mesh/api";
import type { GithubConfig } from "./config";

const TIMEOUT_MS = 10_000;
const PAGE = 100;

/** `unreachable`: try again later. `refused`: GitHub will not do this for this app until something is put right. */
export class GithubError extends Error {
	constructor(
		readonly kind: "unreachable" | "refused",
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

const account = object({ id: int(1), login: text() });
const user = object({ id: int(1), login: text(), type: text(), name: optional(text()) });
const installation = object({ id: int(1), account, permissions: object({ members: optional(text()) }), suspended_at: optional(text()) });
const accessToken = object({ token: text({ max: 2000 }), expires_at: text() });
const membership = object({ state: choice("active", "pending"), organization: account, user: object({ id: int(1) }) });
const appInfo = object({ slug: text(), client_id: text(), html_url: text(), owner: object({ login: text(), type: optional(text()) }) });
const conversion = object({
	slug: text(),
	client_id: text(),
	html_url: text(),
	owner: object({ id: int(1), login: text(), type: text() }),
	client_secret: text(),
	pem: text({ max: 10_000 }),
});
/** GitHub answers this endpoint with 200 whether or not it gave a token. */
const exchanged = object({ access_token: optional(text({ max: 2000 })), error: optional(text()) });

export type Installation = Infer<typeof installation>;
export type NewApp = Infer<typeof conversion>;
export type AppInfo = Infer<typeof appInfo>;
/** What proves to GitHub that the relay is the app. */
export type AppKey = Pick<GithubConfig, "private_key"> & { app: { client_id: string } };

/** A JSON answer as the fields named, so that nothing else of it travels on. */
function read<T>(check: Check<T>, value: unknown, what: string): T {
	try {
		return check(value);
	} catch {
		throw new GithubError("refused", `GitHub's answer about ${what} is not one this relay reads`);
	}
}

interface Answer {
	status: number;
	body: unknown;
	/** The next page of a list. */
	next?: string;
}

/** A list of 100 accounts is about 120 KiB; anything near this is not an answer of GitHub's. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/** A long profile name is no reason to refuse sign-in. Only a usable label is kept. */
const viewer = object({ ...account.shape, name: optional(text({ max: MAX_ANSWER_BYTES })) });
/** A hundred thousand members. */
const MAX_PAGES = 1000;

async function textOf(response: Response): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body ?? []) {
		size += chunk.byteLength;
		if (size > MAX_ANSWER_BYTES) throw new GithubError("refused", "GitHub's answer is too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString();
}

export class GithubApi {
	/** Where people's browsers go. */
	readonly web: string;
	/** Where the relay calls. */
	readonly api: string;
	#now: () => number;
	#closed: AbortSignal;

	constructor(server: string, now: () => number, closed: AbortSignal) {
		this.web = server;
		this.api = server === "https://github.com" ? "https://api.github.com" : `${server}/api/v3`;
		this.#now = now;
		this.#closed = closed;
	}

	async #fetch(url: string, method: string, headers: Record<string, string>, body?: string): Promise<Answer> {
		let response: Response;
		let data: unknown;
		try {
			response = await fetch(url, {
				method,
				// GitHub refuses a request without a User-Agent.
				headers: { "user-agent": "omp-mesh-relay", ...headers },
				body,
				// A redirect could carry a token somewhere else.
				redirect: "manual",
				signal: AbortSignal.any([this.#closed, AbortSignal.timeout(TIMEOUT_MS)]),
			});
			const content = await textOf(response);
			data = content === "" ? undefined : JSON.parse(content);
		} catch (error) {
			if (error instanceof GithubError) throw error;
			throw new GithubError("unreachable", "GitHub did not answer");
		}
		const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
		if (limited || response.status >= 500) throw new GithubError("unreachable", `GitHub answered ${response.status}; try again later`, response.status);
		const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
		return { status: response.status, body: data, next };
	}

	#call(path: string, authorization: string | undefined, method = "GET", body?: object): Promise<Answer> {
		return this.#fetch(
			path.startsWith(`${this.api}/`) ? path : `${this.api}${path}`,
			method,
			{
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
				...(authorization && { authorization }),
				...(body && { "content-type": "application/json" }),
			},
			body && JSON.stringify(body),
		);
	}

	/** 401, 403 and 404 where the thing is known to exist mean that the app may not, not that it is gone. */
	async #expect<T>(check: Check<T>, what: string, answer: Promise<Answer>, status = 200): Promise<T> {
		const found = await answer;
		if (found.status !== status) throw new GithubError("refused", `GitHub refused ${what} (${found.status})`, found.status);
		return read(check, found.body, what);
	}

	/** A JSON Web Token that proves the relay is the app: RS256, ten minutes, issued by the client id. */
	#jwt(config: AppKey): string {
		const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		// A minute back, for a clock that runs ahead of GitHub's.
		const iat = Math.floor(this.#now() / 1000) - 60;
		const data = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat, exp: iat + 600, iss: config.app.client_id })}`;
		return `Bearer ${data}.${sign("RSA-SHA256", Buffer.from(data), config.private_key).toString("base64url")}`;
	}

	/** The code of a sign-in for a token of that person, with the proof that this relay began it. */
	async exchange(config: GithubConfig, code: string, redirect: string, verifier: string): Promise<{ token: string } | { error: string }> {
		const answer = await this.#fetch(
			`${this.web}/login/oauth/access_token`,
			"POST",
			{ accept: "application/json", "content-type": "application/json" },
			JSON.stringify({ client_id: config.app.client_id, client_secret: config.client_secret, code, redirect_uri: redirect, code_verifier: verifier }),
		);
		if (answer.status !== 200) throw new GithubError("refused", `GitHub refused the sign-in code (${answer.status})`, answer.status);
		const found = read(exchanged, answer.body, "a sign-in code");
		return found.access_token ? { token: found.access_token } : { error: found.error ?? "unknown" };
	}

	/** Whom a person's token stands for. */
	viewer(token: string): Promise<Infer<typeof viewer>> {
		return this.#expect(viewer, "who signed in", this.#call("/user", `Bearer ${token}`));
	}

	/** An account by its username, or nothing when there is none. */
	async userByName(login: string, token?: string): Promise<{ id: number; login: string; type: string; name?: string } | undefined> {
		const answer = await this.#call(`/users/${encodeURIComponent(login)}`, token && `Bearer ${token}`);
		if (answer.status === 404) return undefined;
		return this.#expect(user, "that username", Promise.resolve(answer));
	}

	/** An account by its numeric id: what a renamed person is called now. */
	async userById(id: number, token: string): Promise<{ id: number; login: string } | undefined> {
		const answer = await this.#call(`/user/${id}`, `Bearer ${token}`);
		if (answer.status === 404) return undefined;
		return this.#expect(account, "an account", Promise.resolve(answer));
	}

	app(config: AppKey): Promise<AppInfo> {
		return this.#expect(appInfo, "the app's key", this.#call("/app", this.#jwt(config)));
	}

	/**
	 * The app's installation on exactly the organization named, asked with the app's own key. Never taken from a
	 * callback or a setup address, nor the first one the app has: anybody may install a public app.
	 */
	async installation(config: AppKey, organization: string): Promise<Installation | undefined> {
		const answer = await this.#call(`/orgs/${encodeURIComponent(organization)}/installation`, this.#jwt(config));
		if (answer.status === 404) return undefined;
		return this.#expect(installation, "the installation", Promise.resolve(answer));
	}

	async installationToken(config: AppKey, id: number): Promise<{ token: string; expires_at: number }> {
		const made = await this.#expect(accessToken, "a token for the installation", this.#call(`/app/installations/${id}/access_tokens`, this.#jwt(config), "POST"), 201);
		return { token: made.token, expires_at: Date.parse(made.expires_at) };
	}

	/** Every member of the organization by numeric id. A list that cannot be read to its end is not a list. */
	async members(token: string, organization: string): Promise<Map<number, string>> {
		const members = new Map<number, string>();
		let next: string | undefined = `/orgs/${encodeURIComponent(organization)}/members?per_page=${PAGE}`;
		for (let page = 0; next !== undefined; page++) {
			if (page === MAX_PAGES) throw new GithubError("refused", "GitHub's list of members does not end");
			const answer: Answer = await this.#call(next, `Bearer ${token}`);
			for (const each of await this.#expect(list(account), "the list of members", Promise.resolve(answer))) members.set(each.id, each.login);
			next = answer.next;
			if (next !== undefined && !next.startsWith(`${this.api}/`)) throw new GithubError("refused", "GitHub's list of members points elsewhere");
		}
		return members;
	}

	/** `undefined` only for a clear "not a member". */
	async membership(token: string, organization: string, login: string): Promise<{ state: "active" | "pending"; organization: number; user: number } | undefined> {
		const answer = await this.#call(`/orgs/${encodeURIComponent(organization)}/memberships/${encodeURIComponent(login)}`, `Bearer ${token}`);
		if (answer.status === 404) return undefined;
		const found = await this.#expect(membership, "a membership", Promise.resolve(answer));
		return { state: found.state, organization: found.organization.id, user: found.user.id };
	}

	/** What a manifest's one-time code stands for: the app just registered, with its secrets. */
	convert(code: string): Promise<NewApp> {
		return this.#expect(conversion, "the new app", this.#call(`/app-manifests/${encodeURIComponent(code)}/conversions`, undefined, "POST"), 201);
	}
}
