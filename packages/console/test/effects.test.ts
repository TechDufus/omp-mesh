import { expect, test } from "bun:test";
import type { Reason } from "@omp-mesh/api";
import { changeText, differences, teamChange, without } from "../client/app/effects";
import { visible } from "../client/app/format";

test("nothing that cannot be seen is left of a name somebody chose", () => {
	// Joiners, a soft hyphen, an invisible separator, a filler letter, tag characters and marks that turn the text.
	for (const hidden of ["\u200C", "\u200D", "\u200B", "\u00AD", "\u2063", "\u3164", "\u{E0041}", "\u202E", "\u2066", "\uFEFF", "\u0007"]) {
		expect([visible(`a${hidden}lice`), visible(hidden.repeat(3))]).toEqual(["alice", ""]);
	}
});

test("what changed under an open dialog is said fact by fact", () => {
	expect(differences({ Role: "member", Name: "erin" }, { Role: "admin", Name: "erin" })).toEqual(["Role was member, now admin."]);
});

const direct: Reason = { via: "direct" };
const team = (id: string, name: string): Reason => ({ via: "team", team: { id, name } });
const project = (name: string) => ({ id: name, name });
const person = (name: string) => ({ id: name, name });

test("somebody loses only the projects that no other reason keeps", () => {
	const access = [
		{ project: project("web-app"), reasons: [team("1", "platform")] },
		{ project: project("api"), reasons: [team("1", "platform")] },
		{ project: project("billing"), reasons: [team("1", "platform"), team("2", "payments")] },
		{ project: project("docs"), reasons: [direct] },
	];
	expect(changeText("bob", without(access, reason => reason.team?.id === "1"))).toEqual(["bob loses api and web-app.", "bob keeps billing through team payments."]);
});

test("removing a direct membership a team also gives loses nothing", () => {
	const access = [{ project: project("api"), reasons: [direct, team("1", "platform")] }];
	expect(changeText("bob", without(access, reason => reason.via === "direct"))).toEqual(["bob keeps api through team platform."]);
});

test("a team that goes is told person by person, alike outcomes together", () => {
	const gives = [team("1", "platform")];
	const on = [
		{ project: project("api"), people: [{ person: person("alice"), reasons: gives }, { person: person("bob"), reasons: gives }, { person: person("carol"), reasons: [...gives, direct] }] },
		{ project: project("web-app"), people: [{ person: person("alice"), reasons: gives }, { person: person("bob"), reasons: gives }] },
	];
	expect(teamChange(on, "1")).toEqual(["alice and bob lose api and web-app.", "carol keeps api through being added directly."]);
});
