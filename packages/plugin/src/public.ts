import { readFileSync, statSync } from "node:fs";
import { PUBLIC_HOSTS, parseRepo } from "@omp-mesh/protocol";
import { writePrivate } from "./sessions";

interface Verdict {
	/** null: the host could not be asked. */
	public: boolean | null;
	at: number;
}

const PUBLIC_MS = 24 * 60 * 60 * 1000;
const REFUSED_MS = 10 * 60 * 1000;
/** Long enough that a network which swallows requests does not hold up every call for the whole timeout. */
const UNASKED_MS = 60 * 1000;
const TIMEOUT_MS = 3000;
const ADVERTISEMENT = "001e# service=git-upload-pack\n";

/** Whether a host from the fixed list serves a repository to anyone. No other host is ever contacted. */
export class PublicRepos {
	readonly #file: string;
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #asking = new Map<string, Promise<boolean | undefined>>();
	#cacheStamp: string | undefined;
	#cache = new Map<string, Verdict>();

	constructor(options: { file: string; fetch?: typeof fetch; now?: () => number }) {
		this.#file = options.file;
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
	}

	/** Whether it is known to be public. */
	async isPublic(repo: string): Promise<boolean> {
		return (await this.verdict(repo)) === true;
	}

	/** Whether anyone may read it; undefined when its host could not be asked, which says nothing of the repository. */
	verdict(repo: string): Promise<boolean | undefined> {
		if (parseRepo(repo) !== repo || PUBLIC_HOSTS[repo.split("/", 1)[0]] !== true) return Promise.resolve(false);
		const known = this.#cached().get(repo);
		if (known) {
			const age = this.#now() - known.at;
			if (age >= 0 && age < (known.public === null ? UNASKED_MS : known.public ? PUBLIC_MS : REFUSED_MS)) return Promise.resolve(known.public ?? undefined);
		}
		let asking = this.#asking.get(repo);
		if (!asking) {
			asking = this.#ask(repo).finally(() => this.#asking.delete(repo));
			this.#asking.set(repo, asking);
		}
		return asking;
	}

	#cached(): Map<string, Verdict> {
		try {
			const info = statSync(this.#file, { bigint: true });
			const stamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
			if (stamp === this.#cacheStamp) return this.#cache;
			const verdicts = new Map<string, Verdict>();
			const data: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
			if (typeof data === "object" && data !== null) {
				for (const [repo, value] of Object.entries(data)) {
					if (typeof value !== "object" || value === null || !("public" in value) || !("at" in value)) continue;
					if ((typeof value.public === "boolean" || value.public === null) && typeof value.at === "number") verdicts.set(repo, { public: value.public, at: value.at });
				}
			}
			this.#cache = verdicts;
			this.#cacheStamp = stamp;
			return verdicts;
		} catch {
			this.#cacheStamp = undefined;
			return new Map();
		}
	}

	async #ask(repo: string): Promise<boolean | undefined> {
		const answer = await this.#serves(repo);
		try {
			const verdicts = new Map(this.#cached());
			verdicts.set(repo, { public: answer ?? null, at: this.#now() });
			writePrivate(this.#file, `${JSON.stringify(Object.fromEntries(verdicts))}\n`);
			this.#cache = verdicts;
			try {
				const info = statSync(this.#file, { bigint: true });
				this.#cacheStamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
			} catch {
				this.#cacheStamp = undefined;
			}
		} catch {}
		return answer;
	}

	async #serves(repo: string): Promise<boolean | undefined> {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
		try {
			const response = await this.#fetch(`https://${repo}.git/info/refs?service=git-upload-pack`, {
				redirect: "manual",
				credentials: "omit",
				headers: { "user-agent": "git/2 omp-mesh" },
				signal: abort.signal,
			});
			// Too many questions, or trouble of its own: that is no answer about the repository.
			if (response.status === 408 || response.status === 429 || response.status >= 500) return undefined;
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
			return undefined;
		} finally {
			clearTimeout(timer);
			abort.abort();
		}
	}
}
