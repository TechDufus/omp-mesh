// Signing in with GitHub: the signed-out page, and the sign-in again that a change asks for after 15 minutes.
import type { Me, SignInOptions } from "@omp-mesh/api";
import { type ReactNode, useEffect, useState } from "react";
import { Banner, Failed, Loading } from "../kit/states";
import { Dialog } from "../kit/Dialog";
import { back, GithubButton, outcomeText } from "./github";
import { ConfirmButton, passkeysUsable } from "./Passkey";
import { useLoad } from "./query";
import { api, changed, type Ended, freshEnough, loadSession, notify, resume, signedIn, signedOut, signOut, typing, useStore } from "./store";

/** For whoever can reach the relay's machine: the one way in that needs no GitHub. */
export function ConsoleCommand({ first }: { first?: boolean }) {
	return (
		<ol className="steps">
			<li>
				On the computer the relay runs on, run <code>omp-mesh-relay console</code>
				{first && (
					<>
						{" "}
						(the very first time, add your name, which makes you the owner: <code>omp-mesh-relay console alice</code>)
					</>
				)}
				. In a container, which has no shell to open, run it from outside: <code>{`docker exec <container> omp-mesh-relay console${first ? " alice" : ""}`}</code>, or{" "}
				<code>{`kubectl exec deploy/<name> -- omp-mesh-relay console${first ? " alice" : ""}`}</code>.
			</li>
			<li>Open the link it prints and press Sign in. The link works once, for one minute.</li>
			{first && <li>Under Settings, set up sign-in with GitHub, so that nobody needs a command again.</li>}
		</ol>
	);
}

/** Who the button is for, in one line. */
function forWhom({ who, organization }: NonNullable<SignInOptions["github"]>): string {
	if (who === "invited") return "For people who were invited.";
	if (who === "organization") return `For members of ${organization}.`;
	return `For members of ${organization} and people who were invited.`;
}

/** The signed-out page's content: a button where sign-in with GitHub is on, the way to set it up where it is not. */
export function SignedOut({ why }: { why?: string }) {
	const visit = useStore("visit");
	const options = useLoad("session-options", () => api("session.options", {}));
	const github = options.data?.github;
	const problem = visit ? outcomeText(visit, github?.organization) : why;
	const said = problem && (
		<div role="status">
			<Banner tone="note">{problem}</Banner>
		</div>
	);
	if (!options.data) {
		// Trying again asks for the session too: a restarting relay may have failed both, and the session still hold.
		const retry = () => {
			options.reload();
			loadSession();
		};
		return options.error ? <Failed message={options.error} retry={retry} /> : <Loading rows={2} />;
	}
	if (!github) {
		return (
			<>
				<h1>Sign-in is not set up yet</h1>
				{said}
				<p>Whoever runs this relay can come in and set it up:</p>
				<ConsoleCommand first />
			</>
		);
	}
	return (
		<>
			<h1>Sign in to omp-mesh</h1>
			{said}
			<p className="muted">{forWhom(github)}</p>
			<div className="actions">
				<GithubButton className="btn btn-primary" start={() => api("session.github", { back: back() })} autoFocus>
					Sign in with GitHub
				</GithubButton>
			</div>
			<details className="locked-out">
				<summary>Locked out? The person who runs the relay can print a one-time link</summary>
				<ConsoleCommand />
			</details>
		</>
	);
}

/** Shown when a change was refused for want of a sign-in from the last 15 minutes. */
export function SignInAgain({ me }: { me: Me }) {
	if (me.passkeys.required || (me.passkeys.registered > 0 && passkeysUsable(me))) return <ConfirmAgain me={me} />;
	return <GithubAgain me={me} />;
}

/** A passkey is used in place, so nothing typed is lost. */
function ConfirmAgain({ me }: { me: Me }) {
	const usable = me.passkeys.registered > 0 && passkeysUsable(me);
	return (
		<Dialog title="Confirm it is you" onClose={freshEnough}>
			<div className="dialog-body">
				<p>This needs your passkey to have confirmed you in the last 15 minutes. Nothing was changed.</p>
				{usable ? (
					<p>Then press the button again.</p>
				) : (
					<>
						<p>
							No passkey of yours can be used here. Set one up under <a href="#/me">My mesh</a>, or use a one-time link:
						</p>
						<ConsoleCommand />
					</>
				)}
			</div>
			<div className="dialog-foot">
				<button type="button" className="btn" onClick={freshEnough}>
					Not now
				</button>
				{usable && (
					<ConfirmButton
						autoFocus
						done={() => {
							freshEnough();
							changed();
							notify("Confirmed. Press the button again.");
						}}
					/>
				)}
			</div>
		</Dialog>
	);
}

/**
 * The buttons of a dialog that asks the relay first how one signs in here. They come all at once when that is `known`: one
 * that came later would push the others aside, and be under the pointer in place of the one meant.
 */
function Foot({ known, children }: { known: boolean; children: ReactNode }) {
	return (
		<div className="dialog-foot" style={known ? undefined : { visibility: "hidden" }}>
			{children}
		</div>
	);
}

function GithubAgain({ me }: { me: Me }) {
	const options = useLoad("session-options", () => api("session.options", {}));
	const known = options.data !== undefined || options.error !== undefined;
	// With something typed, the sign-in happens in a new tab, and this one keeps it.
	const [keep] = useState(typing);
	const [opened, setOpened] = useState(false);
	// Somebody who has no GitHub account linked would come back as somebody new.
	const github = options.data?.github && me.github;
	return (
		<Dialog title="Sign in again" onClose={freshEnough}>
			<div className="dialog-body">
				<p>Giving more access than before needs a sign-in from the last 15 minutes. Nothing was changed.</p>
				{!known ? (
					<Loading rows={1} />
				) : !github ? (
					<>
						<ConsoleCommand />
						{keep && <p>What you typed stays here: come back to this tab afterwards and press the button again.</p>}
					</>
				) : opened ? (
					<p role="status">Sign in in the new tab. Then close this, and press the button again.</p>
				) : (
					<p>{keep ? "GitHub opens in a new tab, so that what you typed stays here." : "You come back to this page; then do it again."}</p>
				)}
			</div>
			<Foot known={known}>
				<button type="button" className={opened ? "btn btn-primary" : "btn"} onClick={freshEnough}>
					{opened ? "Done" : "Not now"}
				</button>
				{github && !opened && (
					<GithubButton className="btn btn-primary" start={() => api("session.github", { back: back() })} aside={keep ? () => setOpened(true) : undefined} autoFocus>
						Sign in with GitHub
					</GithubButton>
				)}
			</Foot>
		</Dialog>
	);
}

/** Over whatever was typed when the session was lost. Signing in elsewhere in this browser closes it by itself. */
export function SessionEnded({ me, ended: { why, other, passkey } }: { me: Me; ended: Ended }) {
	const options = useLoad("session-options", () => api("session.options", {}));
	const [problem, setProblem] = useState<string>();
	const check = () => void resume().then(setProblem);
	useEffect(() => {
		window.addEventListener("focus", check);
		return () => window.removeEventListener("focus", check);
	}, []);
	if (passkey) {
		return (
			<Dialog title={why} className="blocking">
				<div className="dialog-body">
					<p>What you typed is still here.</p>
				</div>
				<div className="dialog-foot">
					<button type="button" className="btn btn-ghost" onClick={signOut}>
						Sign out
					</button>
					<ConfirmButton autoFocus />
				</div>
			</Dialog>
		);
	}
	return (
		<Dialog title={why} className="blocking">
			<div className="dialog-body">
				<p>
					What you typed as {me.name} is still here. Sign in as {me.name} again in a new tab, then come back.
				</p>
				{options.data && !options.data.github && <ConsoleCommand />}
				{problem && <Banner tone="warn">{problem}</Banner>}
			</div>
			<Foot known={options.data !== undefined || options.error !== undefined}>
				<button type="button" className="btn btn-ghost" onClick={() => (other ? goOnAs(other) : signedOut(why))}>
					{other ? `Go on as ${other.name}` : "Leave without it"}
				</button>
				<button type="button" className="btn" onClick={check}>
					I have signed in
				</button>
				{options.data?.github && (
					<GithubButton className="btn btn-primary" start={() => api("session.github", {})} aside={ignore} autoFocus>
						Sign in with GitHub
					</GithubButton>
				)}
			</Foot>
		</Dialog>
	);
}

/** Nothing is left to do once the new tab is open: the dialog looks by itself whether somebody signed in. */
function ignore(): void {}

/** Drops what was typed for the person it was typed as. */
function goOnAs(other: Me): void {
	signedIn(other);
	changed();
}
