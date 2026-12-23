// Passkeys: one's own under My mesh, and on a person's page what an owner sees of theirs.
import { label as passkeyName, type Me, type Passkey, type PersonDetail } from "@omp-mesh/api";
import { useState } from "react";
import { Dialog } from "../kit/Dialog";
import { Empty } from "../kit/states";
import { type Column, Table } from "../kit/Table";
import { day, moment } from "../app/format";
import { needsCode, NoPasskeyHere, passkeysUsable } from "../app/Passkey";
import { registerPasskey } from "../app/webauthn";
import { useLoad } from "../app/query";
import { api, changed, met } from "../app/store";
import { Confirm, Field, FormDialog, Read, Secret, Section } from "../app/ui";

function columns(remove: (passkey: Passkey) => void): Column<Passkey>[] {
	return [
		{
			key: "name",
			header: "Name",
			cell: each => (
				<>
					{each.name}
					{each.synced && <span className="cell-sub">Also kept by its provider</span>}
					{!each.here && <span className="cell-sub">Made for {each.rp_id}: cannot be used here</span>}
				</>
			),
			sort: each => each.name,
		},
		{ key: "added", header: "Added", cell: each => day(each.created_at), sort: each => each.created_at },
		{ key: "used", header: "Last used", cell: each => (each.used_at === undefined ? <span className="muted">Never</span> : moment(each.used_at)), sort: each => each.used_at ?? 0 },
		{
			key: "remove",
			header: "Actions",
			quiet: true,
			end: true,
			cell: each => (
				<button type="button" className="btn btn-small btn-danger" onClick={() => remove(each)}>
					Remove<span className="sr-only"> the passkey {each.name}</span>
				</button>
			),
		},
	];
}

export function MyPasskeys({ me }: { me: Me }) {
	const passkeys = useLoad("my-passkeys", () => api("me.passkeys", {}), 30_000);
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Passkey>();
	// Members have no use for one; a passkey left from another role is still theirs to remove.
	if (me.role === "member" && !passkeys.data?.items.length) return null;
	const here = passkeysUsable(me);
	return (
		<Section
			title="Passkeys"
			note={me.role === "member" ? undefined : "Signing in with GitHub alone gives you a member’s rights; a passkey confirms that it is you."}
			actions={
				here &&
				me.role !== "member" && (
					<button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
						Add a passkey
					</button>
				)
			}
		>
			{!here && me.role !== "member" && <NoPasskeyHere me={me} />}
			<Read from={passkeys} rows={2}>
				{({ items }) =>
					items.length === 0 ? (
						<Empty title="No passkey yet">{me.passkeys.required ? "Without one, only a one-time link gives you your rights." : "Optional here; required once the relay has a public https address."}</Empty>
					) : (
						<Table label="Your passkeys" columns={columns(setRemoving)} rows={items} rowKey={each => each.id} initialSort="name" />
					)
				}
			</Read>
			{adding && <AddPasskey me={me} onClose={() => setAdding(false)} />}
			{removing && (
				<Confirm
					title={`Remove the passkey ${removing.name}?`}
					confirm="Remove passkey"
					onClose={() => setRemoving(undefined)}
					effects={async () => {
						const { items } = await api("me.passkeys", {});
						const left = items.filter(each => each.id !== removing.id && each.here).length;
						return [
							"It can no longer confirm anything here, and your other browsers are signed out.",
							...(left === 0 && me.passkeys.required ? ["It is your last: after this, only a one-time link or an owner’s code lets you set up another."] : []),
						];
					}}
					onConfirm={async () => {
						await api("me.removePasskey", { passkey: removing.id });
						met(await api("me.get", {}));
						return `Removed the passkey ${removing.name}.`;
					}}
				/>
			)}
		</Section>
	);
}

function AddPasskey({ me, onClose }: { me: Me; onClose: () => void }) {
	const [name, setName] = useState("");
	const [code, setCode] = useState("");
	const coded = needsCode(me);
	const typed = name.trim();
	let wrong: string | undefined;
	try {
		if (typed) passkeyName(typed);
	} catch {
		wrong = "One line of at most 64 characters.";
	}
	return (
		<FormDialog
			title="Add a passkey"
			submit="Set up passkey"
			ready={typed !== "" && !wrong && (!coded || code.trim() !== "")}
			onClose={onClose}
			onSubmit={async () => {
				met(await registerPasskey(typed, coded ? code.trim() : undefined));
				return `Added the passkey ${typed}.`;
			}}
		>
			{coded && <Field label="Code from an owner" value={code} onChange={setCode} autoFocus hint="An owner makes one on your page and hands it to you outside the mesh." />}
			<Field label="Name for this passkey" value={name} onChange={setName} autoFocus={!coded} invalid={wrong} placeholder="work laptop" hint="Say which device or key it is." />
		</FormDialog>
	);
}

/** For owners, on a person's page. */
export function PersonPasskeys({ person, me }: { person: PersonDetail; me: Me }) {
	const passkeys = useLoad(`passkeys:${person.id}`, () => api("people.passkeys", { person: person.id }), 30_000);
	const [removing, setRemoving] = useState<Passkey>();
	const [code, setCode] = useState<{ code?: string; expires_at: number }>();
	const [asking, setAsking] = useState(false);
	const takes = person.role !== "member" && person.state === "active";
	const items = passkeys.data?.items;
	if (!takes && !items?.length) return null;
	// One made for another address of the relay is as good as none.
	const none = items !== undefined && !items.some(each => each.here);
	return (
		<Section
			title="Passkeys"
			actions={
				takes &&
				person.id !== me.id &&
				none && (
					<button type="button" className="btn btn-small" onClick={() => setAsking(true)}>
						Make a passkey code
					</button>
				)
			}
		>
			<Read from={passkeys} rows={2}>
				{({ items }) =>
					items.length === 0 ? (
						<Empty title="No passkey yet">{person.id === me.id ? "Set yours up under My mesh." : `Until ${person.name} has one, signing in with GitHub gives them a member’s rights only.`}</Empty>
					) : (
						<Table label={`Passkeys of ${person.name}`} columns={columns(setRemoving)} rows={items} rowKey={each => each.id} initialSort="name" />
					)
				}
			</Read>
			{asking && (
				<Confirm
					gives
					title={`Make a passkey code for ${person.name}?`}
					confirm="Make code"
					onClose={() => setAsking(false)}
					effects={async () => [
						`Whoever is signed in as ${person.name} and has the code can set up a passkey, and gets the rights of ${person.role === "owner" ? "an owner" : "an admin"}.`,
						"Hand it over outside the mesh, to them only. It works once, for 15 minutes.",
					]}
					onConfirm={async () => {
						setCode(await api("people.createPasskeyCode", { id: crypto.randomUUID(), person: person.id }));
						setAsking(false);
						return null;
					}}
				/>
			)}
			{code && (
				<Dialog
					title={`Passkey code for ${person.name}`}
					onClose={() => {
						setCode(undefined);
						changed();
					}}
				>
					<div className="dialog-body">
						{code.code ? (
							<>
								<Secret label="Code" value={code.code} />
								<p>
									{person.name} signs in, chooses to set up a passkey and enters it, before {moment(code.expires_at)}. It is shown only now.
								</p>
							</>
						) : (
							<p>This code was already shown once and cannot be shown again. Make a new one.</p>
						)}
					</div>
					<div className="dialog-foot">
						<button
							type="button"
							className="btn btn-primary"
							onClick={() => {
								setCode(undefined);
								changed();
							}}
						>
							Done
						</button>
					</div>
				</Dialog>
			)}
			{removing && (
				<Confirm
					title={`Remove ${person.name}’s passkey ${removing.name}?`}
					confirm="Remove passkey"
					onClose={() => setRemoving(undefined)}
					effects={async () => [`${person.name} is signed out everywhere, and this passkey confirms nothing any more.`, "Without another, they need your code or a one-time link to set up a new one."]}
					onConfirm={async () => {
						await api("people.removePasskey", { person: person.id, passkey: removing.id });
						return `Removed the passkey of ${person.name}.`;
					}}
				/>
			)}
		</Section>
	);
}
