import { readFileSync } from "node:fs";
import { PUBLIC_HOSTS, parseRepo } from "@omp-mesh/protocol";
import { writePrivate } from "./sessions";

interface Verdict {
	public: boolean;
	at: number;
}

const PUBLIC_MS = 24 * 60 * 60 * 1000;
const FAILED_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 3000;
const ADVERTISEMENT = "001e# service=git-upload-pack\n";

/** Whether a host from the fixed list serves a repository to anyone. No other host is ever contacted. */
export class PublicRepos {
	readonly #file: string;
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #asking = new Map<string, Promise<boolean>>();

	constructor(options: { file: string; fetch?: typeof fetch; now?: () => number }) {
		this.#file = options.file;
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
	}

	isPublic(repo: string): Promise<boolean> {
		if (parseRepo(repo) !== repo || PUBLIC_HOSTS[repo.split("/", 1)[0]] !== true) return Promise.resolve(false);
		const known = this.#cached().get(repo);
		if (known) {
			const age = this.#now() - known.at;
			if (age >= 0 && age < (known.public ? PUBLIC_MS : FAILED_MS)) return Promise.resolve(known.public);
		}
		let asking = this.#asking.get(repo);
		if (!asking) {
			asking = this.#ask(repo).finally(() => this.#asking.delete(repo));
			this.#asking.set(repo, asking);
		}
		return asking;
	}

	#cached(): Map<string, Verdict> {
		const verdicts = new Map<string, Verdict>();
		try {
			const data: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
			if (typeof data !== "object" || data === null) return verdicts;
			for (const [repo, value] of Object.entries(data)) {
				if (typeof value !== "object" || value === null || !("public" in value) || !("at" in value)) continue;
				if (typeof value.public === "boolean" && typeof value.at === "number") verdicts.set(repo, { public: value.public, at: value.at });
			}
		} catch {}
		return verdicts;
	}

	async #ask(repo: string): Promise<boolean> {
		const answer = await this.#serves(repo);
		try {
			const verdicts = this.#cached();
			verdicts.set(repo, { public: answer, at: this.#now() });
			writePrivate(this.#file, `${JSON.stringify(Object.fromEntries(verdicts))}\n`);
		} catch {}
		return answer;
	}

	async #serves(repo: string): Promise<boolean> {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
		try {
			const response = await this.#fetch(`https://${repo}.git/info/refs?service=git-upload-pack`, {
				redirect: "manual",
				credentials: "omit",
				headers: { "user-agent": "git/2 omp-mesh" },
				signal: abort.signal,
			});
			if (response.status !== 200 || response.headers.get("content-type") !== "application/x-git-upload-pack-advertisement") return false;
			const reader = response.body?.getReader();
			if (!reader) return false;
			let start = "";
			const decoder = new TextDecoder();
			while (start.length < ADVERTISEMENT.length) {
				const { value, done } = await reader.read();
				if (done) break;
				start += decoder.decode(value, { stream: true });
			}
			return start.startsWith(ADVERTISEMENT);
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			abort.abort();
		}
	}
}
