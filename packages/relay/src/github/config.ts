/**
 * The GitHub app this relay signs people in with, in a file of its own that only the relay's user can read. It holds
 * the app's secrets, so it is in no database, answer, log or backup.
 */
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bool, choice, type Infer, int, object, optional, text, WAYS_IN } from "@omp-mesh/api";

export const GITHUB_FILE = "github.json";

const schema = object({
	/** The GitHub server it was registered at. */
	server: text(),
	who: choice(...WAYS_IN),
	/** By its numeric id, which outlives a rename and which nobody else can take over. Absent for invited accounts only. */
	organization: optional(object({ id: int(1), login: text() })),
	app: object({
		slug: text(),
		client_id: text(),
		url: text(),
		owner: object({ login: text(), organization: bool }),
		public: optional(bool),
	}),
	client_secret: text(),
	private_key: text({ max: 10_000 }),
});

export type GithubConfig = Infer<typeof schema>;

export function readConfig(dir: string): GithubConfig | undefined {
	const path = join(dir, GITHUB_FILE);
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return undefined;
		throw error;
	}
	chmodSync(path, 0o600);
	try {
		return schema(JSON.parse(content));
	} catch {
		// Without what was wrong: the message of a parser quotes the file, and the file holds secrets.
		throw new Error(`${path} is damaged; repair it, or remove it and set sign-in with GitHub up again`);
	}
}

export function writeConfig(dir: string, config: GithubConfig): void {
	const path = join(dir, GITHUB_FILE);
	rmSync(`${path}.tmp`, { force: true });
	writeFileSync(`${path}.tmp`, JSON.stringify(config), { mode: 0o600, flag: "wx" });
	renameSync(`${path}.tmp`, path);
}

export const removeConfig = (dir: string): void => rmSync(join(dir, GITHUB_FILE), { force: true });
