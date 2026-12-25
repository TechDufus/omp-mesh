import { label as keyName, type Me, type Scope, SCOPES, type ServiceKey } from "@omp-mesh/api";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../kit/Dialog";
import { Empty, Status } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { counted, listed } from "../app/effects";
import { ago, day } from "../app/format";
import { useLoad } from "../app/query";
import { api, changed } from "../app/store";
import { Check, Confirm, Field, FormDialog, PageHead, Read, Secret, Section } from "../app/ui";

/** What a key with a scope can do, in words. */
const SCOPE_WORDS: Readonly<Record<Scope, string>> = {
	"people:read": "See people",
	"people:write": "Add, suspend and remove members",
	"teams:read": "See teams",
	"teams:write": "Change teams",
	"projects:read": "See projects",
	"projects:write": "Change projects and who is on them",
	"machines:read": "See machines",
	"machines:write": "Remove members’ machines",
	"deliveries:read": "See who wrote to whom, never the text",
	"audit:read": "Read the audit log",
	"health:read": "Read the relay’s health",
	"metrics:read": "See numbers, per person too",
};

const DAY_MS = 86_400_000;

function keyState(key: ServiceKey, now: number) {
	if (key.revoked_at !== undefined) return <Status tone="off" mark="stopped">Revoked {day(key.revoked_at)}</Status>;
	if (key.expires_at <= now) return <Status tone="off" mark="none">Expired</Status>;
	if (key.expires_at - now < 14 * DAY_MS) return <Status tone="warn" mark="alert">Expires {day(key.expires_at)}</Status>;
	return <Status tone="ok" mark="ok">Works until {day(key.expires_at)}</Status>;
}

/** The secret of a key just made or rotated. It is in no other place. */
interface Made {
	name: string;
	secret?: string;
}

export function KeysPage({ me }: { me: Me }) {
	const keys = useLoad("keys", async () => {
		const [list, people] = await Promise.all([api("keys.list", {}), api("people.list", {})]);
		return { items: list.items, roles: new Map(people.items.map(person => [person.id, person.role])) };
	});
	const [creating, setCreating] = useState(false);
	const [rotating, setRotating] = useState<ServiceKey>();
	const [revoking, setRevoking] = useState<ServiceKey>();
	const [made, setMade] = useState<Made>();
	const [ended, setEnded] = useState(false);
	const create = (
		<button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
			<KeyRound size={15} aria-hidden /> New key
		</button>
	);

	return (
		<div className="page">
			<PageHead
				title="Service keys"
				about="A key lets a script use this relay’s API with only the rights you give it. A key can never change admins or owners, make join codes or see message text."
				actions={create}
			/>
			<Read from={keys}>
				{({ items, roles }) => {
					const now = Date.now();
					const over = (key: ServiceKey) => key.revoked_at !== undefined || key.expires_at <= now;
					const gone = items.filter(over).length;
					const shown = items.filter(key => ended || !over(key));
					// An owner's key is kept from other admins.
					const may = (key: ServiceKey) => me.rights === "owner" || roles.get(key.maker.id) !== "owner" || key.maker.id === me.id;
					const columns: Column<ServiceKey>[] = [
						{
							key: "name",
							header: "Key",
							cell: key => (
								<>
									{key.name}
									<span className="cell-sub">{listed(key.scopes.map(scope => SCOPE_WORDS[scope].toLowerCase())) || "no rights"}</span>
								</>
							),
							sort: key => key.name,
						},
						{ key: "state", header: "State", cell: key => keyState(key, now), sort: key => key.expires_at },
						{ key: "maker", header: "Answers for it", cell: key => key.maker.name, sort: key => key.maker.name },
						{ key: "used", header: "Last used", cell: key => (key.last_used_at === undefined ? <span className="muted">Never</span> : ago(key.last_used_at, now)), sort: key => key.last_used_at ?? 0 },
						{
							key: "change",
							header: "Actions",
							quiet: true,
							end: true,
							cell: key =>
								key.revoked_at === undefined &&
								may(key) && (
									<span className="actions">
										<button type="button" className="btn btn-small" onClick={() => setRotating(key)}>
											New secret<span className="sr-only"> for {key.name}</span>
										</button>
										<button type="button" className="btn btn-small btn-danger" onClick={() => setRevoking(key)}>
											Revoke<span className="sr-only"> {key.name}</span>
										</button>
									</span>
								),
						},
					];
					return (
						<Section title="All keys" count={shown.length} actions={gone > 0 && <Check label={`Show revoked and expired (${gone})`} checked={ended} onChange={setEnded} />}>
							{items.length === 0 ? (
								<Empty title="No keys" action={create}>
									Make one when a script or another system has to read or change something here.
								</Empty>
							) : shown.length === 0 ? (
								<Empty title="No key works at the moment" />
							) : (
								<Table label="Service keys" columns={columns} rows={shown} rowKey={key => key.id} initialSort="name" />
							)}
						</Section>
					);
				}}
			</Read>
			{creating && <NewKey onClose={() => setCreating(false)} onMade={setMade} />}
			{rotating && (
				<Confirm
					title={`New secret for ${rotating.name}?`}
					confirm="Make new secret"
					onClose={() => setRotating(undefined)}
					effects={async () => [
						"The old secret stops working at once. Whatever uses it has to be given the new one.",
						`The key lives for another ${counted(Math.round((rotating.expires_at - rotating.created_at) / DAY_MS), "day")}, as long as it was made for, and you become the person who answers for it.`,
					]}
					onConfirm={async () => {
						const { key, secret } = await api("keys.rotate", { key: rotating.id });
						setRotating(undefined);
						setMade({ name: key.name, secret });
						return null;
					}}
				/>
			)}
			{revoking && (
				<Confirm
					title={`Revoke ${revoking.name}?`}
					confirm="Revoke key"
					onClose={() => setRevoking(undefined)}
					effects={async () => [`Whatever uses ${revoking.name} is refused from this moment.`, "A revoked key cannot be brought back. You can make a new one."]}
					onConfirm={async () => {
						await api("keys.revoke", { key: revoking.id });
						return `Revoked ${revoking.name}.`;
					}}
				/>
			)}
			{made && (
				<Dialog
					title={`Secret of ${made.name}`}
					onClose={() => {
						setMade(undefined);
						changed();
					}}
				>
					<div className="dialog-body">
						{made.secret ? (
							<>
								<p>Copy it now. It is shown only this once: the relay keeps a fingerprint of it, not the secret.</p>
								<Secret label="Secret" value={made.secret} />
								<p className="section-note">
									Send it as <code>Authorization: Bearer …</code>
								</p>
							</>
						) : (
							<p>The key was made, but its secret was already given once and cannot be shown again. Make a new secret for it if you did not copy it.</p>
						)}
					</div>
					<div className="dialog-foot">
						<button
							type="button"
							className="btn btn-primary"
							onClick={() => {
								setMade(undefined);
								changed();
							}}
						>
							I have copied it
						</button>
					</div>
				</Dialog>
			)}
		</div>
	);
}

function NewKey({ onClose, onMade }: { onClose: () => void; onMade: (made: Made) => void }) {
	const [name, setName] = useState("");
	const [scopes, setScopes] = useState<readonly Scope[]>([]);
	const [days, setDays] = useState("90");
	const [id] = useState(() => crypto.randomUUID());
	const lasting = Number(days);
	const daysWrong = !Number.isInteger(lasting) || lasting < 1 || lasting > 365;
	let nameWrong = false;
	try {
		if (name) keyName(name);
	} catch {
		nameWrong = true;
	}
	return (
		<FormDialog
			title="New service key"
			submit="Make key"
			ready={name.trim() !== "" && !nameWrong && scopes.length > 0 && !daysWrong}
			onClose={onClose}
			onSubmit={async () => {
				const { key, secret } = await api("keys.create", { id, name: name.trim(), scopes: [...scopes], days: lasting });
				onClose();
				onMade({ name: key.name, secret });
				return null;
			}}
		>
			<Field label="Name" value={name} onChange={setName} autoFocus placeholder="ci reports" hint="Say what will use it." invalid={nameWrong ? "One line of at most 64 characters." : undefined} />
			<fieldset>
				<legend>What it may do</legend>
				{SCOPES.map(scope => (
					<Check
						key={scope}
						label={SCOPE_WORDS[scope]}
						hint={<code>{scope}</code>}
						checked={scopes.includes(scope)}
						onChange={on => setScopes(on ? [...scopes, scope] : scopes.filter(each => each !== scope))}
					/>
				))}
			</fieldset>
			<Field label="Days it lasts" type="number" value={days} onChange={setDays} invalid={daysWrong ? "From 1 to 365 days." : undefined} />
		</FormDialog>
	);
}
