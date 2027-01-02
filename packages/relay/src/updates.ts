/**
 * Checks GitHub Releases for a newer omp-mesh version. Validates only `tag_name` (`vX.Y.Z`) and `published_at` — never
 * release prose or links from the response. Runs automatically only on packaged release builds (or when `--update-url`
 * is given for tests/mirrors), unless disabled in Settings or with `--no-update-check`.
 */
import type { Database } from "bun:sqlite";
import type { Health, InstallMode } from "@omp-mesh/api";
import { BUILD_REVISION, BUILD_TARGET, BUILD_VERSION, detectInstallMode, IS_COMPILED_RELEASE } from "./build-info";

export const DEFAULT_UPDATE_URL = "https://api.github.com/repos/TechDufus/omp-mesh/releases/latest";

const FIRST_CHECK_DELAY_MS = 15_000;
const CHECK_EVERY_MS = 24 * 60 * 60_000;
const MANUAL_COOLDOWN_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const SEMVER_TAG = /^v(\d+\.\d+\.\d+)$/;

export interface UpdateCheckerOptions {
	db: Database;
	now: () => number;
	log: (line: string) => void;
	/** Disables all outbound release checks, overriding the database setting. */
	disabled?: boolean;
	/** Custom release endpoint (e.g. a local test server or mirror). */
	url?: string;
	/** Override built-in version/revision/target/install mode (for tests). */
	version?: string;
	revision?: string;
	target?: string;
	install?: InstallMode;
	/** Whether background checks may run when enabled; defaults to compiled builds or an explicit `url`. */
	auto?: boolean;
	/** Called once each time a newer version is discovered. */
	onAvailable?: (version: string) => void;
}

export class UpdateChecker {
	readonly #db: Database;
	readonly #now: () => number;
	readonly #log: (line: string) => void;
	readonly #forcedOff: boolean;
	readonly #url: string;
	readonly #auto: boolean;
	readonly #onAvailable?: (version: string) => void;
	readonly version: string;
	readonly revision: string | undefined;
	readonly target: string;
	readonly install: InstallMode;

	#etag: string | undefined;
	#latest: string | undefined;
	#publishedAt: number | undefined;
	#checkedAt: number | undefined;
	#problem: string | undefined;
	#loggedVersion: string | undefined;
	#nextAutoAt: number;
	#inFlight: Promise<void> | undefined;
	#closed = false;

	constructor(options: UpdateCheckerOptions) {
		this.#db = options.db;
		this.#now = options.now;
		this.#log = options.log;
		this.#forcedOff = options.disabled === true;
		this.#url = options.url ?? DEFAULT_UPDATE_URL;
		this.#auto = options.auto ?? (IS_COMPILED_RELEASE || options.url !== undefined);
		this.#onAvailable = options.onAvailable;
		this.version = options.version ?? BUILD_VERSION;
		this.revision = options.revision ?? BUILD_REVISION;
		this.target = options.target ?? BUILD_TARGET;
		this.install = options.install ?? detectInstallMode();
		this.#nextAutoAt = this.#now() + FIRST_CHECK_DELAY_MS;
	}

	/** Whether automatic checks are turned on in the database. */
	settingEnabled(): boolean {
		const row = this.#db.query<{ check_updates: number }, []>("SELECT check_updates FROM settings").get();
		return row ? row.check_updates === 1 : true;
	}

	/** True when `--no-update-check` prevents any check. */
	get forcedOff(): boolean {
		return this.#forcedOff;
	}

	/** The newer version string when one is known to be newer than this relay. */
	get availableVersion(): string | undefined {
		return this.#latest !== undefined && isNewer(this.#latest, this.version) ? this.#latest : undefined;
	}

	state(): Health["update"] {
		const available = this.availableVersion !== undefined;
		return {
			enabled: !this.#forcedOff && this.settingEnabled(),
			...(this.#forcedOff ? { forced_off: true } : {}),
			install: this.install,
			target: this.target,
			...(this.#latest !== undefined ? { latest: this.#latest } : {}),
			...(this.#publishedAt !== undefined ? { published_at: this.#publishedAt } : {}),
			available,
			...(this.#checkedAt !== undefined ? { checked_at: this.#checkedAt } : {}),
			...(this.#problem !== undefined ? { problem: this.#problem } : {}),
		};
	}

	/** Called periodically by the relay's sweep timer; fires at most once every 24h when enabled. */
	tick(): void {
		if (this.#closed || !this.#auto || this.#forcedOff || this.#inFlight || this.#now() < this.#nextAutoAt) return;
		if (!this.settingEnabled()) return;
		this.#nextAutoAt = this.#now() + CHECK_EVERY_MS;
		void this.#run();
	}

	/** Explicit check requested by an admin/owner. Returns once the check completes (or uses a recent cached result). */
	async checkNow(): Promise<void> {
		if (this.#forcedOff) throw new Error("update checks are turned off on this relay (--no-update-check)");
		if (this.#inFlight) return this.#inFlight;
		if (this.#checkedAt !== undefined && this.#now() - this.#checkedAt < MANUAL_COOLDOWN_MS) return;
		this.#nextAutoAt = this.#now() + CHECK_EVERY_MS;
		return this.#run();
	}

	close(): void {
		this.#closed = true;
	}

	#run(): Promise<void> {
		const work = this.#fetch().finally(() => {
			if (this.#inFlight === work) this.#inFlight = undefined;
		});
		this.#inFlight = work;
		return work;
	}

	async #fetch(): Promise<void> {
		const headers: Record<string, string> = {
			accept: "application/vnd.github+json",
			"user-agent": `omp-mesh-relay/${this.version}`,
		};
		if (this.#etag) headers["if-none-match"] = this.#etag;
		let response: Response;
		try {
			response = await fetch(this.#url, { headers, redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		} catch {
			this.#problem = "could not reach GitHub Releases";
			this.#checkedAt = this.#now();
			return;
		}
		if (this.#closed) return;
		if (response.status === 304) {
			this.#problem = undefined;
			this.#checkedAt = this.#now();
			return;
		}
		if (response.status === 403 || response.status === 429) {
			this.#problem = "GitHub Releases rate-limited the check";
			this.#checkedAt = this.#now();
			return;
		}
		if (!response.ok) {
			this.#problem = `GitHub Releases answered ${response.status}`;
			this.#checkedAt = this.#now();
			return;
		}
		let parsed: unknown;
		try {
			const bytes = await readBounded(response, MAX_RESPONSE_BYTES);
			parsed = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			this.#problem = "the release answer could not be read";
			this.#checkedAt = this.#now();
			return;
		}
		if (this.#closed) return;
		const tag = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "tag_name") : undefined;
		const match = typeof tag === "string" ? SEMVER_TAG.exec(tag) : null;
		if (!match) {
			this.#problem = "the latest release has no vX.Y.Z tag";
			this.#checkedAt = this.#now();
			return;
		}
		const latest = match[1];
		const publishedRaw = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "published_at") : undefined;
		const publishedMs = typeof publishedRaw === "string" ? Date.parse(publishedRaw) : Number.NaN;
		const etag = response.headers.get("etag");
		if (etag) this.#etag = etag;
		this.#latest = latest;
		this.#publishedAt = Number.isFinite(publishedMs) ? publishedMs : undefined;
		this.#problem = undefined;
		this.#checkedAt = this.#now();
		if (isNewer(latest, this.version) && this.#loggedVersion !== latest) {
			this.#loggedVersion = latest;
			this.#log(`a newer release of omp-mesh is available: v${latest} (this relay runs ${this.version})`);
			this.#onAvailable?.(latest);
		}
	}
}

export function isNewer(candidate: string, current: string): boolean {
	if (!/^\d+\.\d+\.\d+$/.test(candidate) || !/^\d+\.\d+\.\d+$/.test(current)) return false;
	return Bun.semver.order(candidate, current) > 0;
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new Error("too large");
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
