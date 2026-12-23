import type { Me } from "@omp-mesh/api";
import { useState } from "react";
import { Empty } from "../kit/states";
import { useLoad } from "../app/query";
import { api } from "../app/store";
import { Field, PageHead, Read, Section } from "../app/ui";
import { Machines, mayTouch } from "./parts";

export function MachinesPage({ me }: { me: Me }) {
	const [find, setFind] = useState("");
	const machines = useLoad(
		"machines",
		async () => {
			const [list, people] = await Promise.all([api("machines.list", {}), api("people.list", {})]);
			return { items: list.items, roles: new Map(people.items.map(person => [person.id, person.role])) };
		},
		5000,
	);
	return (
		<div className="page">
			<PageHead title="Machines" about="Every computer that has joined this relay. Remove one that is lost or no longer used: it is disconnected at once." />
			<Read from={machines}>
				{({ items, roles }) => {
					const wanted = find.trim().toLowerCase();
					const shown = items.filter(machine => machine.name.toLowerCase().includes(wanted) || machine.person.name.includes(wanted));
					return (
						<Section title="All machines" count={shown.length} actions={items.length > 0 && <Field inline label="Find by machine or person" type="search" value={find} onChange={setFind} />}>
							{items.length === 0 ? (
								<Empty title="No machine has joined yet">
									A person makes a join code under My mesh and runs <code>/mesh connect</code> in omp. The first code for somebody else comes from <code>omp-mesh-relay invite --member name</code> on the relay’s machine.
								</Empty>
							) : shown.length === 0 ? (
								<Empty title="Nothing matches">No machine or person contains “{find.trim()}”.</Empty>
							) : (
								<Machines machines={shown} owners remove={machine => mayTouch(me, { id: machine.person.id, role: roles.get(machine.person.id) ?? "member" })} />
							)}
						</Section>
					);
				}}
			</Read>
		</div>
	);
}
