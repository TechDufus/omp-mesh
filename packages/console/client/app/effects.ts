// What a change will do to people's access, in words. Worked out from the reasons the relay gives, the same ones the
// relay's own comparison uses: somebody loses a project only when no reason is left.
import type { Reason, Ref } from "@omp-mesh/api";

export interface Access {
	project: Ref;
	reasons: readonly Reason[];
}

export interface Change {
	/** Projects with no reason left. */
	loses: string[];
	/** Projects a reason remains for, and which. */
	keeps: { project: string; through: string }[];
}

/** `"api"`, `"api and web-app"`, `"api, billing and web-app"`. */
export function listed(names: readonly string[]): string {
	if (names.length < 2) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function counted(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

export function throughText(reasons: readonly Reason[]): string {
	return listed(reasons.map(reason => (reason.via === "direct" ? "being added directly" : `team ${reason.team?.name ?? "unknown"}`)));
}

/** The projects touched by taking away every reason `taken` matches. */
export function without(access: readonly Access[], taken: (reason: Reason, project: Ref) => boolean): Change {
	const change: Change = { loses: [], keeps: [] };
	for (const { project, reasons } of access) {
		const left = reasons.filter(reason => !taken(reason, project));
		if (left.length === reasons.length) continue;
		if (left.length === 0) change.loses.push(project.name);
		else change.keeps.push({ project: project.name, through: throughText(left) });
	}
	change.loses.sort();
	return change;
}

/** `Bob loses api and web-app. Bob keeps billing through team payments.` */
export function changeText(name: string, change: Change): string[] {
	const lines: string[] = [];
	if (change.loses.length > 0) lines.push(`${name} loses ${listed(change.loses)}.`);
	const kept = new Map<string, string[]>();
	for (const { project, through } of change.keeps) kept.set(through, [...(kept.get(through) ?? []), project]);
	for (const [through, projects] of kept) lines.push(`${name} keeps ${listed(projects.toSorted())} through ${through}.`);
	if (lines.length === 0) lines.push(`${name} loses no project.`);
	return lines;
}

/** What several people lose and keep when a team stops giving them the projects in `on`; alike outcomes share a line. */
export function teamChange(on: readonly { project: Ref; people: readonly { person: Ref; reasons: readonly Reason[] }[] }[], team: string): string[] {
	const access = new Map<string, Access[]>();
	for (const { project, people } of on) {
		for (const { person, reasons } of people) access.set(person.name, [...(access.get(person.name) ?? []), { project, reasons }]);
	}
	const losing = new Map<string, string[]>();
	const keeping = new Map<string, string[]>();
	for (const name of [...access.keys()].toSorted()) {
		const { loses, keeps } = without(access.get(name) ?? [], reason => reason.team?.id === team);
		if (loses.length > 0) losing.set(listed(loses), [...(losing.get(listed(loses)) ?? []), name]);
		for (const { project, through } of keeps) {
			const rest = `${project} through ${through}`;
			keeping.set(rest, [...(keeping.get(rest) ?? []), name]);
		}
	}
	const lines = [
		...[...losing].map(([projects, names]) => `${listed(names)} ${names.length === 1 ? "loses" : "lose"} ${projects}.`),
		...[...keeping].map(([rest, names]) => `${listed(names)} ${names.length === 1 ? "keeps" : "keep"} ${rest}.`),
	];
	return lines.length > 0 ? lines : ["Nobody loses a project."];
}

/** What a dialog was opened on, as named facts in words. */
export type Facts = Readonly<Record<string, string>>;

/** `Role was member, now admin.` for every fact that differs. */
export function differences(before: Facts, after: Facts): string[] {
	return Object.keys(after)
		.filter(name => before[name] !== after[name])
		.map(name => `${name} was ${before[name]}, now ${after[name]}.`);
}

/** What follows for anything that ends access, after the list of who loses what. */
export const ENDS = "Messages still waiting for those projects are refused, and replies to conversations there stop working.";
