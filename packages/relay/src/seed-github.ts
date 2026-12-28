#!/usr/bin/env bun
/**
 * An invented GitHub for tests and for trying sign-in: it plays the pages and endpoints the relay uses, and refuses
 * what GitHub refuses, such as a wrong PKCE verifier, a used code, another redirect address or an expired token of
 * the app. `bun packages/relay/src/seed-github.ts [--port 8766]`, then `serve --github-url http://127.0.0.1:8766`.
 */
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { parseArgs } from "node:util";
import { newSecret, sha256 } from "@omp-mesh/protocol";

export interface InventedUser {
	login: string;
	id: number;
	name?: string;
}

export interface InventedOrganization {
	login: string;
	id: number;
	/** By user id. */
	members: Map<number, "active" | "pending">;
}

export interface InventedApp {
	id: number;
	slug: string;
	client_id: string;
	client_secret: string;
	/** PEM. */
	private_key: string;
	/** The account it was registered under. */
	owner: { login: string; id: number; type: "User" | "Organization" };
	public: boolean;
	callbacks: string[];
	setup_url?: string;
	/** `default_permissions` of its manifest. */
	members: boolean;
}

export interface Installation {
	id: number;
	app: number;
	organization: string;
	members: boolean;
}

/** What the company of the demo and its neighbours look like at this GitHub. */
export const PEOPLE: readonly InventedUser[] = [
	...["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy", "niaj", "olivia"].map((login, i) => ({ login, id: 1001 + i })),
	{ login: "kim", id: 2001, name: "Kim, new in acme" },
	{ login: "pat", id: 2002, name: "Pat, invited to acme, not yet accepted" },
	{ login: "mallory", id: 3001, name: "Mallory, outside acme, not invited" },
	{ login: "trent", id: 3002, name: "Trent, outside acme" },
	{ login: "sam", id: 3003, name: "Sam, outside acme" },
	{ login: "eve", id: 3004, name: "Eve, of example-labs" },
];

/** Who is in acme: the demo's people without frank, who has left, plus kim; pat is only invited. */
const ACME: [login: string, state: "active" | "pending"][] = [
	...["alice", "bob", "carol", "dave", "erin", "grace", "heidi", "ivan", "judy", "niaj", "olivia", "kim"].map((login): [string, "active"] => [login, "active"]),
	["pat", "pending"],
];

const PAGE_DEFAULT = 30;
const CODE_MS = 10 * 60_000;

export interface InventedGithubOptions {
	port?: number;
	/** The clock it checks the app's tokens against. */
	now?: () => number;
}

interface Code {
	app: number;
	user: number;
	redirect: string;
	challenge: string;
	expires: number;
}

export interface InventedGithub {
	readonly url: string;
	readonly users: Map<number, InventedUser>;
	readonly organizations: Map<string, InventedOrganization>;
	readonly apps: Map<number, InventedApp>;
	readonly installations: Installation[];
	/** Every path asked for, in order. */
	readonly requests: string[];
	/**
	 * Nothing answers as it should: `down` for every call of the API, `forbidden` for those about members, `huge` with
	 * more than anybody should read, `elsewhere` with a redirect to another host.
	 */
	failing: "down" | "forbidden" | "huge" | "elsewhere" | undefined;
	/** Ids left out of the list of members, as when it shifts between pages. */
	readonly unlisted: Set<number>;
	user(login: string): InventedUser;
	/** Without `state`, out of the organization. */
	setMember(organization: string, login: string, state?: "active" | "pending"): void;
	rename(login: string, to: string): void;
	createApp(app: Omit<InventedApp, "id" | "private_key" | "client_secret" | "client_id" | "slug"> & Partial<Pick<InventedApp, "private_key" | "client_secret" | "client_id" | "slug">>): InventedApp;
	install(app: InventedApp, organization: string): Installation;
	/** What a browser does on the authorize page when the person is `login`: the address it is sent back to. */
	approve(authorizeUrl: string, login: string): Promise<string>;
	stop(): void;
}

const privateKeyPem = (): string => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => Response.json(body, { status, headers });
const notFound = (): Response => json({ message: "Not Found" }, 404);

const escaped = (text: string): string => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200): Response {
	return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invented GitHub: ${escaped(title)}</title></head><body><main><h1>Invented GitHub: ${escaped(title)}</h1>${body}</main></body></html>`, {
		status,
		headers: { "content-type": "text/html; charset=utf-8" },
	});
}

const redirect = (to: string): Response => new Response(undefined, { status: 302, headers: { location: to } });

function withQuery(url: string, params: Record<string, string>): string {
	const made = new URL(url);
	for (const [name, value] of Object.entries(params)) made.searchParams.set(name, value);
	return made.toString();
}

export function startGithub(options: InventedGithubOptions = {}): InventedGithub {
	const now = options.now ?? Date.now;
	const users = new Map(PEOPLE.map(user => [user.id, { ...user }]));
	const userByLogin = (login: string) => [...users.values()].find(user => user.login.toLowerCase() === login.toLowerCase());
	const organizations = new Map<string, InventedOrganization>([
		["acme", { login: "acme", id: 9001, members: new Map(ACME.map(([login, state]) => [userByLogin(login)?.id ?? 0, state])) }],
		["example-labs", { login: "example-labs", id: 9002, members: new Map([[3004, "active"]]) }],
	]);
	const apps = new Map<number, InventedApp>();
	const installations: Installation[] = [];
	const codes = new Map<string, Code>();
	const userTokens = new Map<string, number>();
	const installationTokens = new Map<string, { installation: number; expires: number }>();
	const pendingApps = new Map<string, { manifest: Record<string, unknown>; organization?: string; state: string }>();
	const conversions = new Map<string, number>();
	let serial = 100;

	const appByClient = (id: string) => [...apps.values()].find(app => app.client_id === id);

	/** The app a JSON Web Token proves to be, as GitHub checks it: signed by its key, young, and issued by it. */
	const appOfJwt = (authorization: string | null): InventedApp | undefined => {
		const [header, payload, signature] = authorization?.replace(/^Bearer /, "").split(".") ?? [];
		if (!header || !payload || !signature) return undefined;
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iat?: number; exp?: number; iss?: string };
		if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "RS256") return undefined;
		const app = appByClient(claims.iss ?? "") ?? apps.get(Number(claims.iss));
		const seconds = now() / 1000;
		if (!app || typeof claims.iat !== "number" || typeof claims.exp !== "number" || claims.iat > seconds || claims.exp <= seconds || claims.exp > seconds + 600) return undefined;
		const signed = verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), createPublicKey(app.private_key), Buffer.from(signature, "base64url"));
		return signed ? app : undefined;
	};

	const installationOfToken = (authorization: string | null): Installation | undefined => {
		const token = installationTokens.get(authorization?.replace(/^Bearer /, "") ?? "");
		return token && token.expires > now() ? installations.find(each => each.id === token.installation) : undefined;
	};

	const account = (organization: InventedOrganization) => ({ id: organization.id, login: organization.login, type: "Organization" });
	const installationBody = (installation: Installation) => {
		const organization = organizations.get(installation.organization) as InventedOrganization;
		return { id: installation.id, account: account(organization), permissions: installation.members ? { members: "read", metadata: "read" } : { metadata: "read" }, suspended_at: null };
	};

	const createApp: InventedGithub["createApp"] = given => {
		const id = ++serial;
		const app: InventedApp = {
			...given,
			id,
			slug: given.slug ?? `invented-app-${id}`,
			client_id: given.client_id ?? `Iv23li${id}`,
			client_secret: given.client_secret ?? newSecret(),
			private_key: given.private_key ?? privateKeyPem(),
		};
		apps.set(id, app);
		return app;
	};

	const install = (app: InventedApp, organization: string): Installation => {
		const installation = { id: ++serial, app: app.id, organization, members: app.members };
		installations.push(installation);
		return installation;
	};

	/** The page a person sees when an app asks to know who they are. */
	const authorize = (url: URL): Response => {
		const app = appByClient(url.searchParams.get("client_id") ?? "");
		if (!app) return page("no such app", "<p>Nothing is registered under this client id.</p>", 404);
		const state = url.searchParams.get("state") ?? "";
		const back = url.searchParams.get("redirect_uri") ?? app.callbacks[0];
		if (!app.callbacks.includes(back)) return redirect(withQuery(app.callbacks[0], { error: "redirect_uri_mismatch", state }));
		const challenge = url.searchParams.get("code_challenge") ?? "";
		if (url.searchParams.get("code_challenge_method") !== "S256" || challenge.length !== 43) return page("PKCE is required", "<p>Send an S256 code_challenge.</p>", 400);
		const choices = [...users.values()].map(user => {
			const query = new URLSearchParams({ client_id: app.client_id, redirect_uri: back, state, code_challenge: challenge, login: user.login });
			return `<li><a href="/login/oauth/continue?${escaped(query.toString())}">continue as ${escaped(user.login)}</a>${user.name ? ` (${escaped(user.name)})` : ""}</li>`;
		});
		return page("authorize", `<ul>${choices.join("")}</ul><p><a href="${escaped(withQuery(back, { error: "access_denied", state }))}">Cancel</a></p>`);
	};

	const proceed = (url: URL): Response => {
		const app = appByClient(url.searchParams.get("client_id") ?? "");
		const user = userByLogin(url.searchParams.get("login") ?? "");
		const back = url.searchParams.get("redirect_uri") ?? "";
		if (!app || !user || !app.callbacks.includes(back)) return page("not possible", "<p>Start again.</p>", 400);
		// "Only members of the organization that owns it can authorize it" (a private app).
		const owns = app.owner.type === "Organization" ? organizations.get(app.owner.login)?.members.get(user.id) === "active" : app.owner.id === user.id;
		if (!app.public && !owns) return page("this app is private", `<p>${escaped(user.login)} cannot authorize it.</p>`, 404);
		const code = newSecret();
		codes.set(code, { app: app.id, user: user.id, redirect: back, challenge: url.searchParams.get("code_challenge") ?? "", expires: now() + CODE_MS });
		return redirect(withQuery(back, { code, state: url.searchParams.get("state") ?? "" }));
	};

	const exchange = async (request: Request): Promise<Response> => {
		const body = (await request.json()) as Record<string, string>;
		const app = appByClient(body.client_id);
		if (!app || app.client_secret !== body.client_secret) return json({ error: "incorrect_client_credentials" });
		const code = codes.get(body.code);
		// A code works once, whether or not the rest was right.
		codes.delete(body.code);
		if (!code || code.app !== app.id || code.expires <= now()) return json({ error: "bad_verification_code" });
		if (body.redirect_uri !== code.redirect) return json({ error: "redirect_uri_mismatch" });
		if (sha256(body.code_verifier ?? "") !== code.challenge) return json({ error: "bad_verification_code" });
		const token = `ghu_${newSecret()}`;
		userTokens.set(token, code.user);
		return json({ access_token: token, token_type: "bearer", scope: "" });
	};

	/** The manifest posted by a browser, shown to whoever is to register the app. */
	const registerPage = async (request: Request, url: URL, organization: string | undefined): Promise<Response> => {
		const form = await request.formData();
		const manifest = JSON.parse(String(form.get("manifest"))) as Record<string, unknown>;
		if (typeof manifest.url !== "string" || typeof manifest.redirect_url !== "string" || "hook_attributes" in manifest) return page("manifest refused", "<p>url and redirect_url are needed, and no webhook.</p>", 422);
		const id = newSecret();
		pendingApps.set(id, { manifest, organization, state: url.searchParams.get("state") ?? "" });
		const who = organization ?? "alice";
		const permissions = manifest.default_permissions ? JSON.stringify(manifest.default_permissions) : "no permissions";
		return page("create GitHub App", `<p>${escaped(String(manifest.name))} for ${escaped(who)}, ${manifest.public ? "public" : "private"}, ${escaped(permissions)}</p><p><a href="/apps-create?pending=${id}">Create GitHub App</a></p>`);
	};

	const create = (url: URL): Response => {
		const pending = pendingApps.get(url.searchParams.get("pending") ?? "");
		pendingApps.delete(url.searchParams.get("pending") ?? "");
		if (!pending) return page("not possible", "<p>Start again.</p>", 400);
		const { manifest, organization, state } = pending;
		const named = organization === undefined ? undefined : organizations.get(organization);
		const personal = userByLogin("alice") as InventedUser;
		const app = createApp({
			slug: String(manifest.name).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
			owner: named ? { login: named.login, id: named.id, type: "Organization" } : { login: personal.login, id: personal.id, type: "User" },
			public: manifest.public === true,
			callbacks: (manifest.callback_urls as string[] | undefined) ?? [],
			setup_url: typeof manifest.setup_url === "string" ? manifest.setup_url : undefined,
			members: (manifest.default_permissions as { members?: string } | undefined)?.members === "read",
		});
		const code = newSecret();
		conversions.set(code, app.id);
		return redirect(withQuery(String(manifest.redirect_url), { code, state }));
	};

	const appPages = (url: URL, slug: string, rest: string): Response => {
		const app = [...apps.values()].find(each => each.slug === slug);
		if (!app) return page("no such app", "", 404);
		if (rest !== "/installations/new") return page(app.slug, `<p><a href="/apps/${escaped(app.slug)}/installations/new">Install</a></p>`);
		const organization = url.searchParams.get("organization");
		if (!organization) {
			const choices = [...organizations.keys()].map(name => `<li><a href="?organization=${escaped(name)}">Install on ${escaped(name)}</a></li>`);
			return page(`install ${app.slug}`, `<ul>${choices.join("")}</ul>`);
		}
		if (!organizations.has(organization) || (!app.public && app.owner.login !== organization)) return page("cannot be installed there", "", 404);
		const installation = install(app, organization);
		return app.setup_url ? redirect(withQuery(app.setup_url, { installation_id: String(installation.id), setup_action: "install" })) : page("installed", "");
	};

	const api = (request: Request, url: URL, path: string): Response => {
		if (github.failing === "down") return json({ message: "Server Error" }, 503);
		if (github.failing === "huge") return json({ message: "x".repeat(2 * 1024 * 1024) });
		if (github.failing === "elsewhere") return redirect(`http://localhost:${new URL(github.url).port}/api/v3${path}`);
		if (!request.headers.get("user-agent")) return json({ message: "Request forbidden by administrative rules" }, 403);
		const authorization = request.headers.get("authorization");
		const parts = path.split("/").slice(1).map(decodeURIComponent);

		if (request.method === "POST" && parts[0] === "app-manifests" && parts[2] === "conversions") {
			const app = apps.get(conversions.get(parts[1]) ?? 0);
			conversions.delete(parts[1]);
			if (!app) return notFound();
			return json(
				{ id: app.id, slug: app.slug, client_id: app.client_id, html_url: `${github.url}/apps/${app.slug}`, owner: app.owner, client_secret: app.client_secret, pem: app.private_key, webhook_secret: null },
				201,
			);
		}
		if (path === "/user") {
			const user = users.get(userTokens.get(authorization?.replace(/^Bearer /, "") ?? "") ?? 0);
			return user ? json({ id: user.id, login: user.login, type: "User", name: user.name ?? null }) : json({ message: "Requires authentication" }, 401);
		}
		if (parts[0] === "users" && parts.length === 2) {
			const user = userByLogin(parts[1]);
			return user ? json({ id: user.id, login: user.login, type: "User", name: user.name ?? null }) : notFound();
		}
		if (parts[0] === "user" && parts.length === 2) {
			const user = users.get(Number(parts[1]));
			return user ? json({ id: user.id, login: user.login, type: "User" }) : notFound();
		}
		if (path === "/app" || path === "/app/installations" || (parts[0] === "orgs" && parts[2] === "installation") || (parts[0] === "app" && parts[3] === "access_tokens")) {
			const app = appOfJwt(authorization);
			if (!app) return json({ message: "A JSON web token could not be decoded" }, 401);
			if (path === "/app") return json({ id: app.id, slug: app.slug, client_id: app.client_id, html_url: `${github.url}/apps/${app.slug}`, owner: app.owner });
			const own = installations.filter(each => each.app === app.id);
			// Listed with somebody else's first, as anybody may install a public app: whoever takes the first is wrong.
			if (path === "/app/installations") return json([...own].sort((a, b) => Number(a.organization === app.owner.login) - Number(b.organization === app.owner.login)).map(installationBody));
			if (parts[0] === "orgs") {
				const found = own.find(each => each.organization.toLowerCase() === parts[1].toLowerCase());
				return found ? json(installationBody(found)) : notFound();
			}
			const installation = own.find(each => each.id === Number(parts[2]));
			if (!installation || request.method !== "POST") return notFound();
			const token = `ghs_${newSecret()}`;
			installationTokens.set(token, { installation: installation.id, expires: now() + 3_600_000 });
			return json({ token, expires_at: new Date(now() + 3_600_000).toISOString() }, 201);
		}
		if (parts[0] === "orgs" && (parts[2] === "members" || parts[2] === "memberships")) {
			const installation = installationOfToken(authorization);
			const organization = organizations.get(parts[1]);
			if (github.failing === "forbidden" || (installation && (!installation.members || installation.organization !== organization?.login))) {
				return json({ message: "Resource not accessible by integration" }, 403);
			}
			if (!installation || !organization) return json({ message: "Requires authentication" }, 401);
			if (parts[2] === "memberships") {
				const user = userByLogin(parts[3] ?? "");
				const state = user && organization.members.get(user.id);
				return user && state ? json({ state, role: "member", organization: account(organization), user: { id: user.id, login: user.login } }) : notFound();
			}
			const listed = [...organization.members].flatMap(([id, state]) => (state === "active" && !github.unlisted.has(id) ? (users.get(id) ?? []) : []));
			const size = Number(url.searchParams.get("per_page") ?? PAGE_DEFAULT);
			const number = Number(url.searchParams.get("page") ?? 1);
			const next = number * size < listed.length ? { link: `<${github.url}/api/v3${path}?per_page=${size}&page=${number + 1}>; rel="next"` } : undefined;
			return json(listed.slice((number - 1) * size, number * size).map(user => ({ id: user.id, login: user.login })), 200, next);
		}
		return notFound();
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port ?? 0,
		async fetch(request) {
			const url = new URL(request.url);
			const { pathname } = url;
			github.requests.push(`${request.method} ${pathname}`);
			if (pathname.startsWith("/api/v3/")) return api(request, url, pathname.slice("/api/v3".length));
			if (pathname === "/login/oauth/authorize") return authorize(url);
			if (pathname === "/login/oauth/continue") return proceed(url);
			if (pathname === "/login/oauth/access_token" && request.method === "POST") return exchange(request);
			const registering = /^(?:\/organizations\/([^/]+))?\/settings\/apps\/new$/.exec(pathname);
			if (registering && request.method === "POST") return registerPage(request, url, registering[1]);
			if (pathname === "/apps-create") return create(url);
			const app = /^\/apps\/([^/]+)(\/.*)?$/.exec(pathname);
			if (app) return appPages(url, app[1], app[2] ?? "");
			return page("no such page", "", 404);
		},
	});

	const github: InventedGithub = {
		url: `http://127.0.0.1:${server.port}`,
		users,
		organizations,
		apps,
		installations,
		requests: [],
		failing: undefined,
		unlisted: new Set(),
		user(login) {
			const found = userByLogin(login);
			if (!found) throw new Error(`there is no invented user ${login}`);
			return found;
		},
		setMember(organization, login, state) {
			const found = organizations.get(organization);
			if (!found) throw new Error(`there is no invented organization ${organization}`);
			if (state === undefined) found.members.delete(github.user(login).id);
			else found.members.set(github.user(login).id, state);
		},
		rename(login, to) {
			github.user(login).login = to;
		},
		createApp,
		install,
		async approve(authorizeUrl, login) {
			const shown = authorize(new URL(authorizeUrl));
			const sent = shown.headers.get("location");
			if (sent) return sent;
			const query = new URL(authorizeUrl).searchParams;
			query.set("login", login);
			const answer = proceed(new URL(`${github.url}/login/oauth/continue?${query}`));
			const location = answer.headers.get("location");
			if (!location) throw new Error(`invented GitHub did not let ${login} authorize (${answer.status})`);
			return location;
		},
		stop() {
			void server.stop(true);
		},
	};
	return github;
}

if (import.meta.main) {
	const { values } = parseArgs({ args: process.argv.slice(2), options: { port: { type: "string" } } });
	const github = startGithub({ port: Number(values.port ?? 8766) });
	console.log(`invented GitHub at ${github.url}; organizations acme and example-labs\nserve the relay with --github-url ${github.url}`);
}
