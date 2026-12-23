import { expect, test } from "bun:test";
import type { Reason } from "@omp-mesh/api";
import { changeText, teamChange, without } from "../client/app/effects";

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
