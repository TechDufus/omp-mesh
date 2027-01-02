/** What this machine knows about each relay it joined. One folder per relay, named by the relay's key. */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Catalog, exportKey, importKey, type KeyPair, type MeshDevice, ownerOf, parseCatalog, sameText, signStatement, type UsageMode, verifyStatement, vouchMac } from "@omp-mesh/protocol";
import type { RelayScope } from "./binding";

export interface RelaySettings {
	key: string;
	url: string;
	member: string;
	device: string;
	deviceName: string;
	/** Repository owners the person accepted for this relay. */
	owners: string[];
	/** Owners the relay named later that the person did not want. */
	declined?: string[];
	/** Checkouts that belong only partly to this relay, and what the person said about them. */
	checkouts: Record<string, boolean>;
	/** Keys of the person's own devices: vouched for by one already in this list, or by the code this device joined with. */
	trusted: string[];
	/** Codes made here that were not used yet, with the secret the relay never saw. */
	minted: Record<string, string>;
	/** Set by hand to keep this relay to one omp profile and daemon directory. */
	profile?: string;
	daemonDir?: string;
	/** Set by hand: how many runs in an hour messages may start or join in each conversation on this machine. Absent: no limit (D56). */
	maxRunsPerHour?: number;
	/** Absent until the person was told that this relay records numbers. */
	numbers?: NumbersSettings;
}

/** What the person was told the relay records, and whether it wants numbers now. */
export interface NumbersSettings {
	told: UsageMode;
	on: boolean;
}

export function writePrivate(file: string, text: string): void {
	const temporary = `${file}.${process.pid}.${crypto.randomUUID()}`;
	writeFileSync(temporary, text, { mode: 0o600, flush: true });
	renameSync(temporary, file);
}

export class RelayStore {
	readonly #dir: string;
	readonly #key: KeyPair;
	#settings: RelaySettings;
	#catalog: Catalog;
	#settingsStamp: string | undefined;
	#label: string | undefined;
	#scope: RelayScope | undefined;

	private constructor(dir: string, settings: RelaySettings, key: KeyPair, catalog: Catalog) {
		this.#dir = dir;
		this.#settings = settings;
		this.#key = key;
		this.#catalog = catalog;
	}

	static create(root: string, settings: RelaySettings, key: KeyPair): RelayStore {
		const dir = join(root, "relays", settings.key);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// Written whole: what an earlier membership left there belongs to a key that is gone, and so do its numbers.
		rmSync(join(dir, "numbers"), { recursive: true, force: true });
		rmSync(join(dir, "peer-mail.key"), { force: true });
		writePrivate(join(dir, "device.key"), exportKey(key));
		writePrivate(join(dir, "relay.json"), JSON.stringify(settings, null, "\t"));
		return new RelayStore(dir, settings, key, { version: 0, projects: [] });
	}

	/** Every relay this machine joined. A damaged folder is reported and left out: that relay is then simply not there. */
	static all(root: string, damaged: (key: string) => void): RelayStore[] {
		let names: string[];
		try {
			names = readdirSync(join(root, "relays"));
		} catch {
			return [];
		}
		return names.flatMap(name => {
			try {
				return [RelayStore.#open(join(root, "relays", name))];
			} catch {
				damaged(name);
				return [];
			}
		});
	}

	static #open(dir: string): RelayStore {
		const settings: RelaySettings = JSON.parse(readFileSync(join(dir, "relay.json"), "utf8"));
		const store = new RelayStore(dir, settings, importKey(readFileSync(join(dir, "device.key"), "utf8")), { version: 0, projects: [] });
		try {
			const { payload, sig }: { payload: string; sig: string } = JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8"));
			if (verifyStatement(settings.key, ["catalog", settings.key, payload], sig)) store.#catalog = parseCatalog(payload);
		} catch {
			// Not fetched yet, or damaged: no repository matches until the next connection brings a new one.
		}
		return store;
	}

	get dir(): string {
		return this.#dir;
	}
	get settings(): RelaySettings {
		return this.#settings;
	}
	/** The person's own limit on runs from messages, if they set one; what is no whole number from 1 sets none. */
	get maxRunsPerHour(): number | undefined {
		const limit = this.#settings.maxRunsPerHour;
		return limit !== undefined && Number.isInteger(limit) && limit > 0 ? limit : undefined;
	}
	/** What stands there instead of such a number, as written. */
	get ignoredLimit(): string | undefined {
		const limit = this.#settings.maxRunsPerHour;
		return limit === undefined || this.maxRunsPerHour !== undefined ? undefined : JSON.stringify(limit).slice(0, 40);
	}
	get deviceKey(): KeyPair {
		return this.#key;
	}
	get catalog(): Catalog {
		return this.#catalog;
	}
	/** What the relay is called in front of a person; with the port, which may be all that tells two relays apart. */
	get label(): string {
		return (this.#label ??= new URL(this.#settings.url).host);
	}

	/** Whether the relay's list names this repository, whatever the person said about its owner. */
	lists(repo: string): boolean {
		return this.#catalog.projects.some(project => project.remotes.includes(repo));
	}

	/** Forgets every No about this folder and these repositories, so that the person is asked again. False when there was none. */
	reconsider(root: string, repos: string[]): boolean {
		const owners = new Set(repos.filter(repo => this.lists(repo)).map(ownerOf));
		let changed = false;
		this.update(now => {
			const declined = (now.declined ?? []).filter(owner => !owners.has(owner));
			const { [root]: said, ...checkouts } = now.checkouts;
			changed = said === false || declined.length < (now.declined ?? []).length;
			return { declined, ...(said === false ? { checkouts } : {}) };
		});
		return changed;
	}

	/** Re-reads settings written by another omp without touching the file on disk. */
	reload(): void {
		const file = join(this.#dir, "relay.json");
		// Throws when another omp left the relay meanwhile: there is nothing to read any more.
		const info = statSync(file, { bigint: true });
		const stamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
		if (stamp === this.#settingsStamp) return;
		this.#settings = JSON.parse(readFileSync(file, "utf8"));
		this.#settingsStamp = stamp;
		this.#label = undefined;
		this.#scope = undefined;
	}

	/** Changes settings on top of what another omp may have written since. */
	update(change: Partial<RelaySettings> | ((now: RelaySettings) => Partial<RelaySettings>)): void {
		const file = join(this.#dir, "relay.json");
		// Throws when another omp left the relay meanwhile: there is nothing to change any more.
		this.#settings = JSON.parse(readFileSync(file, "utf8"));
		this.#settings = { ...this.#settings, ...(typeof change === "function" ? change(this.#settings) : change) };
		writePrivate(file, JSON.stringify(this.#settings, null, "\t"));
		try {
			const info = statSync(file, { bigint: true });
			this.#settingsStamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
		} catch {
			this.#settingsStamp = undefined;
		}
		this.#label = undefined;
		this.#scope = undefined;
	}

	/** Takes a list of projects from the relay; false when the relay did not sign it, or signed something else. */
	setCatalog(payload: string, sig: string): boolean {
		if (!verifyStatement(this.#settings.key, ["catalog", this.#settings.key, payload], sig)) return false;
		try {
			this.#catalog = parseCatalog(payload);
		} catch {
			return false;
		}
		this.#scope = undefined;
		writePrivate(join(this.#dir, "catalog.json"), JSON.stringify({ payload, sig }));
		return true;
	}

	/** Owners the relay lists repositories of that the person was not asked about, here or in another omp. */
	newOwners(): string[] {
		this.reload();
		const { owners, declined = [] } = this.#settings;
		const named = new Set(this.#catalog.projects.flatMap(project => project.remotes.map(ownerOf)));
		return [...named].filter(owner => !owners.includes(owner) && !declined.includes(owner)).sort();
	}

	scope(): RelayScope {
		if (this.#scope !== undefined) return this.#scope;
		const repos: Record<string, string[]> = {};
		for (const project of this.#catalog.projects) {
			for (const repo of project.remotes) {
				if (!this.#settings.owners.includes(ownerOf(repo))) continue;
				repos[repo] = [...(Object.hasOwn(repos, repo) ? repos[repo] : []), project.name];
			}
		}
		const { key, owners, profile, daemonDir } = this.#settings;
		return (this.#scope = { key, label: this.label, owners, repos, ...(profile ? { profile } : {}), ...(daemonDir ? { daemonDir } : {}) });
	}

	/**
	 * Learns the person's own devices from what the relay passes on, trusting none of it: a key counts when a trusted key
	 * signed for it, or when it proves the secret of a code made here. Returns the keys this device should now sign for,
	 * and the names of machines that count as the person's from now on.
	 */
	learnDevices(devices: MeshDevice[]): { certify: string[]; added: string[] } {
		const { key: relay, member, minted } = this.#settings;
		const trusted = new Set([...this.#settings.trusted, this.#key.publicKey]);
		const vouched: string[] = [];
		const used: string[] = [];
		for (const { key, vouch } of devices) {
			const secret = vouch && Object.hasOwn(minted, vouch.code) ? minted[vouch.code] : undefined;
			if (!vouch || !secret || !sameText(vouchMac(secret, relay, key), vouch.mac)) continue;
			trusted.add(key);
			vouched.push(key);
			used.push(vouch.code);
		}
		for (let grew = true; grew; ) {
			grew = false;
			for (const { key, certs } of devices) {
				if (trusted.has(key) || !certs.some(({ by, sig }) => trusted.has(by) && verifyStatement(by, ["device", relay, member, key], sig))) continue;
				trusted.add(key);
				grew = true;
			}
		}
		// Whoever joined with a code signs back for the device that made it, so that later devices can follow either way.
		const own = this.#key.publicKey;
		const added = devices.filter(({ key }) => key !== own && trusted.has(key) && !this.#settings.trusted.includes(key)).map(({ name }) => name);
		const unsigned = devices.filter(({ key, certs }) => key !== own && this.#settings.trusted.includes(key) && !certs.some(cert => cert.by === own));
		if (trusted.size > this.#settings.trusted.length || used.length > 0) {
			this.update(now => ({
				trusted: [...new Set([...now.trusted, ...trusted])],
				minted: Object.fromEntries(Object.entries(now.minted).filter(([code]) => !used.includes(code))),
			}));
		}
		return { certify: [...new Set([...vouched, ...unsigned.map(({ key }) => key)])], added };
	}

	certify(about: string): { about: string; sig: string } {
		return { about, sig: signStatement(this.#key, ["device", this.#settings.key, this.#settings.member, about]) };
	}

	forget(): void {
		rmSync(this.#dir, { recursive: true, force: true });
	}
}
