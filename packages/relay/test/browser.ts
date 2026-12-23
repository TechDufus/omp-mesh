/** A browser as far as the relay can tell: it keeps cookies, says where it is and follows the visits to GitHub. */
import { type Call, createClient, type Input } from "@omp-mesh/api";
import type { InventedGithub } from "../src/seed-github";
import type { Mesh } from "./harness";

export class Browser {
	readonly cookies = new Map<string, string>();
	readonly call: Call;
	userAgent = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";

	constructor(readonly mesh: Mesh) {
		this.call = createClient({ base: this.base, fetch: (url, init) => this.fetch(url, init) });
	}

	get base(): string {
		return this.mesh.relay.url.replace(/^ws/, "http");
	}

	async fetch(url: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("user-agent", this.userAgent);
		if (init.method !== undefined && init.method !== "GET" && !headers.has("origin")) headers.set("origin", this.base);
		if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
		const response = await fetch(url.startsWith("/") ? `${this.base}${url}` : url, { ...init, headers, redirect: "manual" });
		for (const cookie of response.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const at = pair.indexOf("=");
			const value = pair.slice(at + 1);
			if (value) this.cookies.set(pair.slice(0, at), value);
			else this.cookies.delete(pair.slice(0, at));
		}
		return response;
	}

	/** Where the relay sends this browser from an address it came to, then what its page is told there. */
	async visit(url: string): Promise<string> {
		const location = (await this.fetch(url)).headers.get("location");
		if (location === null) throw new Error(`${url} sent the browser nowhere`);
		const { outcome, login } = await this.call("session.visit", {});
		return [location, outcome, login].filter(part => part !== undefined).join(" ");
	}

	/** Signs in with the command line's link, as the console does. */
	async console(name?: string): Promise<this> {
		const { message } = await this.mesh.admin({ cmd: "console", name });
		await this.call("session.open", { token: (message ?? "").split("=")[1] });
		return this;
	}

	/** Through GitHub as `login`; answers where the browser ends up. */
	async github(github: InventedGithub, login: string, start: { url: string }): Promise<string> {
		return this.visit(await github.approve(start.url, login));
	}

	async signIn(github: InventedGithub, login: string, input: Input<"session.github"> = {}): Promise<string> {
		return this.github(github, login, await this.call("session.github", input));
	}

	/** Registers the app through the manifest flow and, with an organization, installs it there, `between` the two. */
	async setUp(github: InventedGithub, input: Input<"github.setup">, between?: () => void): Promise<string> {
		const { url } = await this.call("github.setup", input);
		const registering = await (await this.fetch(url)).text();
		const unescape = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
		const action = unescape(/action="([^"]+)"/.exec(registering)?.[1] ?? "");
		const manifest = unescape(/name="manifest" value="([^"]+)"/.exec(registering)?.[1] ?? "");
		const form = await (await fetch(action, { method: "POST", body: new URLSearchParams({ manifest }) })).text();
		const create = /href="(\/apps-create[^"]+)"/.exec(form)?.[1] ?? "";
		const created = await fetch(`${github.url}${create}`, { redirect: "manual" });
		const location = await this.visit(created.headers.get("location") ?? "");
		if (input.organization === undefined || location !== "/#/settings created") return location;
		between?.();
		const app = [...github.apps.values()].at(-1);
		const installed = await fetch(`${github.url}/apps/${app?.slug}/installations/new?organization=${input.organization}`, { redirect: "manual" });
		return this.visit(installed.headers.get("location") ?? "");
	}
}
