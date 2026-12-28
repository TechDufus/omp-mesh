import type { Health, Machine, Me, Person, ServiceKey } from "@omp-mesh/api";
import type { ReactNode } from "react";
import { Empty, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { counted, listed } from "../app/effects";
import { calendar, day } from "../app/format";
import { useLoad } from "../app/query";
import { api } from "../app/store";
import { Figures, PageHead, Read, Section } from "../app/ui";
import { Glance } from "./metrics";
import { Login, PersonLink, workText } from "./parts";

interface Online {
	person: Machine["person"];
	machines: Machine[];
}

const ONLINE: Column<Online>[] = [
	{ key: "person", header: "Person", cell: row => <PersonLink person={row.person} />, sort: row => row.person.name },
	{ key: "machines", header: "Machines", cell: row => listed(row.machines.map(machine => machine.name)) },
	{ key: "work", header: "Now", cell: row => workText(row.machines.flatMap(machine => machine.conversations)) },
];

interface Attention {
	id: string;
	/** `bad` is broken now; `warn` needs somebody; `off` is worth knowing. */
	tone: "bad" | "warn" | "off";
	text: ReactNode;
}

const DAY_MS = 86_400_000;

function attention(health: Health, people: readonly Person[], machines: readonly Machine[], keys: readonly ServiceKey[], me: Me): Attention[] {
	const found: Attention[] = [];
	const { failed_24h, held } = health.deliveries;
	const { required, origin, elsewhere, without } = health.passkeys;
	if (required && origin === undefined) {
		found.push({ id: "passkey-address", tone: "bad", text: "Owners and admins need a passkey, and this relay has no address one works at: it needs an https public address with a name. Until then only a one-time link gives them their rights." });
	} else if (required && without.length > 0) {
		const other = without.find(person => person.id !== me.id);
		found.push({
			id: "passkeys",
			tone: "warn",
			text: (
				<>
					{listed(without.map(person => person.name))} {without.length === 1 ? "has" : "have"} no passkey, and sign{without.length === 1 ? "s" : ""} in with a member’s rights only.{" "}
					{!other ? (
						<a href="#/me">Set yours up</a>
					) : me.rights === "owner" ? (
						<a href={`#/people/${other.id}`}>Make a code for {other.name}</a>
					) : (
						"An owner can make a code on their page."
					)}
				</>
			),
		});
	}
	if (elsewhere > 0) {
		found.push({ id: "passkeys-elsewhere", tone: "warn", text: `${counted(elsewhere, "passkey was", "passkeys were")} made for another address of the relay and cannot be used.` });
	}
	if (health.proxy) {
		found.push({
			id: "proxy",
			tone: "bad",
			text: (
				<>
					The proxy in front of the relay does not pass requests on as it must, and some are refused. <a href="#/health">See Health</a>
				</>
			),
		});
	}
	if (health.github?.problem !== undefined) {
		found.push({
			id: "github",
			tone: health.github.waiting ? "bad" : "warn",
			text: (
				<>
					Comparing with the organization: {health.github.problem}
					{health.github.waiting && " New connections of people who sign in with GitHub wait until it works again."}{" "}
					{me.rights === "owner" && <a href="#/settings">Sign-in with GitHub</a>}
				</>
			),
		});
	}
	for (const { person, github, ends } of health.ending) {
		found.push({
			id: `ending-${person.id}`,
			tone: "warn",
			text: (
				<>
					<PersonLink person={person} />
					<Login name={person.name} github={github} />
					’s invitation ends on {calendar(ends, true)}, and they are suspended then. Set a later date on their page if they stay.
				</>
			),
		});
	}
	if (failed_24h > 0) {
		found.push({
			id: "failed",
			tone: "bad",
			text: (
				<>
					{counted(failed_24h, "message")} could not be delivered in the last 24 hours. <a href="#/deliveries?state=failed">See deliveries</a>
				</>
			),
		});
	}
	if (held > 0) {
		found.push({
			id: "held",
			tone: "warn",
			text: (
				<>
					{counted(held, "message")} {held === 1 ? "waits" : "wait"} at the relay, for a limit to have room or for the recipient. <a href="#/deliveries?state=held">See deliveries</a>
				</>
			),
		});
	}
	for (const machine of machines) {
		if (machine.vouched) continue;
		found.push({
			id: machine.id,
			tone: "warn",
			text: (
				<>
					<PersonLink person={machine.person} />’s machine “{machine.name}” gets no messages yet: none of their other machines has vouched for it. They run <code>/mesh connect</code> on a machine that is already in, and paste that code on “{machine.name}”.
				</>
			),
		});
	}
	const now = health.now;
	for (const key of keys) {
		if (key.revoked_at !== undefined || key.expires_at <= now || key.expires_at - now > 14 * DAY_MS) continue;
		found.push({
			id: key.id,
			tone: "warn",
			text: (
				<>
					The service key {key.name} stops working on {day(key.expires_at)}. <a href="#/keys">Give it a new secret</a>
				</>
			),
		});
	}
	if (!health.backup || now - health.backup.at > 7 * DAY_MS) {
		found.push({
			id: "backup",
			tone: "warn",
			text: (
				<>
					{health.backup ? `The last backup made here is from ${day(health.backup.at)}.` : "No backup has been made from the console."}{" "}
					{me.rights === "owner" ? <a href="#/health">Make one</a> : "An owner can make one under Health."}
				</>
			),
		});
	}
	const suspended = people.filter(person => person.state === "suspended");
	if (suspended.length > 0) {
		found.push({
			id: "suspended",
			tone: "off",
			text: (
				<>
					{listed(suspended.map(person => person.name))} {suspended.length === 1 ? "is" : "are"} suspended. <a href="#/people">People</a>
				</>
			),
		});
	}
	if (health.update.available && health.update.latest) {
		found.push({
			id: "update",
			tone: "off",
			text: (
				<>
					omp-mesh {health.update.latest} is available (this relay runs {health.version}). <a href="#/health">See Health</a>
				</>
			),
		});
	}
	return found;
}

export function OverviewPage({ me }: { me: Me }) {
	const overview = useLoad(
		"overview",
		async () => {
			const [health, people, machines, keys] = await Promise.all([api("health.get", {}), api("people.list", {}), api("machines.list", {}), api("keys.list", {})]);
			return { health, people: people.items, machines: machines.items, keys: keys.items };
		},
		5000,
	);
	return (
		<div className="page">
			<PageHead title="Overview" about="Who is connected to the relay right now, and what needs you." />
			<Read from={overview}>
				{({ health, people, machines, keys }) => {
					const items = attention(health, people, machines, keys, me);
					const online = new Map<string, Online>();
					for (const machine of machines) {
						if (machine.conversations.length === 0) continue;
						const row = online.get(machine.person.id) ?? { person: machine.person, machines: [] };
						row.machines.push(machine);
						online.set(machine.person.id, row);
					}
					return (
						<>
							<Figures
								small
								items={[
									{ label: "People connected", value: `${health.connected.people} of ${health.people.active}` },
									{ label: "Machines connected", value: `${health.connected.machines} of ${health.machines.active}` },
									{ label: "Conversations", value: health.connected.conversations },
									{ label: "Projects", value: health.projects },
									{ label: "Teams", value: health.teams },
								]}
							/>
							{!health.github && me.rights === "owner" && (
								<Section title="Sign-in with GitHub is not set up">
									<p>
										Until it is, the only way in is a one-time link printed on the relay’s machine. <a href="#/settings">Set it up</a>
									</p>
								</Section>
							)}
							{health.projects === 0 && (
								<Section title="Set up the mesh in three steps">
									<p>
										<a href="#/projects">Create a project</a> with its repositories, <a href="#/people">add people</a> to it, and have each of them connect their machine.
									</p>
								</Section>
							)}
							{/* Above the numbers, which arrive later and grow: its links would move from under a press. */}
							<Section title="Needs attention" count={items.length}>
								{items.length === 0 ? (
									<Empty title="Nothing needs you right now" />
								) : (
									<ul className="row-list">
										{items.map(item => (
											<li key={item.id} className="attention">
												<Status tone={item.tone} mark={item.tone === "bad" ? "stopped" : item.tone === "warn" ? "alert" : "paused"}>
													<span className="sr-only">{item.tone === "bad" ? "Problem" : item.tone === "warn" ? "To do" : "Note"}</span>
												</Status>
												<span className="row-main">{item.text}</span>
											</li>
										))}
									</ul>
								)}
							</Section>
							<Glance />
							<Section title="Connected now" count={online.size}>
								{online.size === 0 ? (
									<Empty title="Nobody is connected">A person appears here while omp is open in a repository of one of their projects.</Empty>
								) : (
									<Table label="People connected now" columns={ONLINE} rows={[...online.values()]} rowKey={row => row.person.id} initialSort="person" />
								)}
							</Section>
						</>
					);
				}}
			</Read>
		</div>
	);
}
