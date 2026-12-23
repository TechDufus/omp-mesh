// A dialog that changes something stands on what was there when it was opened, whatever the page reads meanwhile: that
// version goes with the change, so that the relay refuses one made on outdated facts.
import type { PersonDetail, Project } from "@omp-mesh/api";
import { useState } from "react";
import { differences, type Facts, listed } from "./effects";
import { api } from "./store";

/** Keeps `current` as it was. `renew` is for after that refusal: it reads anew, adopts it and says what differs. */
export function useOpened<T>(current: T, read: () => Promise<T>, facts: (of: T) => Facts) {
	const [opened, setOpened] = useState(current);
	const renew = async () => {
		const now = await read();
		setOpened(now);
		return differences(facts(opened), facts(now));
	};
	return { opened, renew };
}

const personFacts = (person: PersonDetail): Facts => ({
	"Their name": person.name,
	"Their role": person.role,
	"Their state": person.state,
	"Why they are suspended": listed(person.suspended_for) || "nothing",
	"Their teams": listed(person.teams.map(team => team.name).toSorted()) || "none",
	"The number of their machines": String(person.machine_count),
	"Their GitHub account": person.github?.login ?? "none",
	"The end of their invitation": person.github?.invitation?.ends ?? "none",
});

export const usePerson = (person: PersonDetail) => useOpened(person, () => api("people.get", { person: person.id }), personFacts);

const projectFacts = (project: Project): Facts => ({
	"Its name": project.name,
	"Its visibility": project.hidden ? "only its people" : "everyone",
	"Whether it is archived": project.archived ? "yes" : "no",
	"Its repositories": listed(project.repositories.toSorted()) || "none",
	"Its teams": listed((project.teams ?? []).map(team => team.name).toSorted()) || "none",
});

export const useProject = (project: Project) => useOpened(project, () => api("projects.get", { project: project.id }), projectFacts);

/** What a list of teams and one team's page both know of a team. */
interface NamedTeam {
	id: string;
	name: string;
	version: number;
}

export function useTeam(team: NamedTeam) {
	const read = () => api("teams.get", { team: team.id });
	const facts = (of: NamedTeam): Facts => ({ "Its name": of.name });
	return useOpened<NamedTeam>(team, read, facts);
}
