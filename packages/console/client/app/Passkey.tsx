// What an owner or admin meets after GitHub: confirm with a passkey, set up the first one, or go on with a member's
// rights.
import type { Me } from "@omp-mesh/api";
import { useState } from "react";
import { Failed } from "../kit/states";
import { Field } from "./ui";
import { followable } from "./github";
import { confirmWithPasskey, registerPasskey } from "./webauthn";
import { ConsoleCommand } from "./SignIn";
import { explain, goWithout, met, signOut } from "./store";

const AS = { owner: "an owner", admin: "an admin", member: "a member" } as const;

/** Whether an owner's code is what allows registering: nothing else vouches for this session. */
export const needsCode = (me: Me): boolean => !me.passkeys.confirmed && me.passkeys.registered === 0;

/** Why no passkey can be used in this tab, and where one can; absent when it can. */
export function NoPasskeyHere({ me }: { me: Me }) {
	const { origin } = me.passkeys;
	if (origin === undefined) {
		return (
			<p>
				This relay has no address that passkeys work at. Whoever runs it gives it one with <code>omp-mesh-relay serve --public-url https://…</code>, with a name and not a bare address. On the relay’s own computer, open the console at{" "}
				<code>http://localhost</code> and its port.
			</p>
		);
	}
	return (
		<p>
			Passkeys work at <a href={followable(origin)}>{origin}</a>. Open the console there.
		</p>
	);
}

export const passkeysUsable = (me: Me): boolean => me.passkeys.origin === window.location.origin;

/** A button that asks the browser for the passkey. `done` is told after the session has its rights. */
export function ConfirmButton({ done, autoFocus }: { done?: () => void; autoFocus?: boolean }) {
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const confirm = () => {
		if (busy) return;
		setBusy(true);
		setProblem(undefined);
		confirmWithPasskey().then(
			me => {
				met(me);
				done?.();
			},
			(cause: unknown) => {
				setBusy(false);
				setProblem(explain(cause));
			},
		);
	};
	return (
		<>
			<button type="button" className="btn btn-primary" onClick={confirm} aria-disabled={busy || undefined} autoFocus={autoFocus}>
				{busy ? "Waiting for your passkey…" : "Confirm with passkey"}
			</button>
			{problem && <Failed message={problem} />}
		</>
	);
}

function FirstPasskey({ me }: { me: Me }) {
	const [name, setName] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const coded = needsCode(me);
	const ready = name.trim() !== "" && (!coded || code.trim() !== "");
	return (
		<form
			className="stack"
			onSubmit={event => {
				event.preventDefault();
				if (busy || !ready) return;
				setBusy(true);
				setProblem(undefined);
				registerPasskey(name.trim(), coded ? code.trim() : undefined).then(met, (cause: unknown) => {
					setBusy(false);
					setProblem(explain(cause));
				});
			}}
		>
			{coded && (
				<p>
					You have no passkey yet. Ask an owner to make a code on your page, or have the person who runs the relay print you a one-time link. A sign-in with GitHub alone cannot set up the first one.
				</p>
			)}
			{coded && <Field label="Code from an owner" value={code} onChange={setCode} autoFocus />}
			<Field label="Name for this passkey" value={name} onChange={setName} autoFocus={!coded} placeholder="work laptop" />
			{problem && <Failed message={problem} />}
			<div className="actions">
				<button type="submit" className="btn btn-primary" disabled={!ready} aria-disabled={busy || undefined}>
					{busy ? "Waiting for your device…" : "Set up passkey"}
				</button>
			</div>
		</form>
	);
}

/** The page between signing in and the console, for those whose role takes a passkey. */
export function PasskeyGate({ me }: { me: Me }) {
	const has = me.passkeys.registered > 0;
	return (
		<>
			<h1>{has ? "Confirm it is you" : "Set up a passkey"}</h1>
			<p>
				You are signed in as <strong>{me.name}</strong>. As {AS[me.role]} you confirm with a passkey before you can run the mesh.
			</p>
			{!passkeysUsable(me) ? (
				<>
					<NoPasskeyHere me={me} />
					<p>Until then, a one-time link gives you your rights:</p>
					<ConsoleCommand />
				</>
			) : has ? (
				<div className="actions">
					<ConfirmButton autoFocus />
				</div>
			) : (
				<FirstPasskey me={me} />
			)}
			<div className="actions">
				<button type="button" className="btn" onClick={() => goWithout(me, true)}>
					Go on without it
				</button>
				<button type="button" className="btn btn-ghost" onClick={signOut}>
					Sign out
				</button>
			</div>
			<p className="muted">Without it you have a member’s rights: your own machines, projects and numbers. Lost it? Another owner can remove it on your page, or a one-time link lets you set up a new one.</p>
		</>
	);
}
