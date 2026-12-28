/** Members, projects and devices. No dot, so a conversation (`bob@laptop.1`) never reads as a project (`bob@web-app`). */
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HANDLE = /^(.+)\.([1-9][0-9]{0,8})$/;
/** Git allows more; what is left out never reaches a screen or another machine. */
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** Stands for "one member of this project", so no member may be called that. */
export const ANYONE = "anyone";
/** Words omp gives a meaning of their own in `agent://`, and `me`, which stands for the person writing. */
const RESERVED: Record<string, true> = { [ANYONE]: true, all: true, peers: true, parent: true, main: true, me: true };

/** What the audit log calls whoever is not a person. */
const MISLEADING: Record<string, true> = { relay: true, stranger: true, cli: true, commandline: true, somebodynotsignedin: true };

/**
 * Whether a name would read like the relay, its command line or somebody not signed in. Nothing new is called so; what
 * already is keeps working, which is why the checks of names do not include this one.
 */
export const isMisleadingName = (text: string): boolean => MISLEADING[text.toLowerCase().replace(/[^a-z0-9]+/g, "")] === true;

export const isName = (text: string): boolean => NAME.test(text);
export const isMemberName = (text: string): boolean => NAME.test(text) && RESERVED[text] !== true;
export const isUuid = (text: string): boolean => UUID.test(text);
export const isBranch = (text: string): boolean => BRANCH.test(text);

/** GitHub Enterprise managed users may have an underscore in their login. */
export const isGithubLogin = (text: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(text);

/** A short, single-line label, not arbitrary GitHub profile text. Still self-reported, never proof of identity. */
const NAME_PART = /^\p{L}[\p{L}\p{M}]*(?:['’-]\p{L}[\p{L}\p{M}]*)*\.?$/u;
export function isProfileName(text: string): boolean {
	if (text.length > 64) return false;
	const parts = text.split(" ");
	return parts.length <= 6 && parts.every(part => NAME_PART.test(part));
}

/** A file or folder in a repository, from its top and with `/`; `.` is the whole repository. */
export function isRepoPath(text: string): boolean {
	if (text === ".") return true;
	return text.length <= 200 && text.isWellFormed() && !/[\p{Cc}\p{Cf}\\`]/u.test(text) && text.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export type Address =
	| { kind: "person"; member: string; project: string }
	| { kind: "anyone"; project: string }
	| { kind: "conversation"; member: string; device: string; n: number };

export function parseAddress(text: string): Address | undefined {
	const at = text.indexOf("@");
	const member = text.slice(0, at);
	const rest = text.slice(at + 1);
	if (at < 0 || !isName(member)) return undefined;
	const handle = HANDLE.exec(rest);
	if (handle) {
		if (!isName(handle[1]) || !isMemberName(member)) return undefined;
		return { kind: "conversation", member, device: handle[1], n: Number(handle[2]) };
	}
	if (!isName(rest)) return undefined;
	if (member === ANYONE) return { kind: "anyone", project: rest };
	return isMemberName(member) ? { kind: "person", member, project: rest } : undefined;
}

/** `text` as a device or member name, from a hostname or a login; undefined when nothing usable is left. */
export function toName(text: string): string | undefined {
	const name = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 24)
		.replace(/^-+|-+$/g, "");
	return isMemberName(name) ? name : undefined;
}
