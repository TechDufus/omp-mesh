// Visits to GitHub and back: the button that starts one, and what the console says when the browser returns.
import { GITHUB_OUTCOMES, type GithubOutcome, operations } from "@omp-mesh/api";
import { type ReactNode, useRef, useState } from "react";
import { Failed } from "../kit/states";
import { explain } from "./store";

export interface Visit {
	outcome: GithubOutcome;
	/** The GitHub account that was turned away. */
	login?: string;
}

const LOGIN = /^[A-Za-z0-9_-]{1,39}$/;

/** An address to link or go to, when it is a web address: never a `javascript:` or `data:` one. */
export function followable(url: string | undefined): string | undefined {
	if (url === undefined || !URL.canParse(url)) return;
	const { protocol } = new URL(url);
	return protocol === "https:" || protocol === "http:" ? url : undefined;
}

/** Characters that turn or hide the text around them. */
const UNSEEN = /[\p{Cc}\p{Bidi_Control}\u200B\u2060\uFEFF]/gu;
const SHOWN = 40;

/**
 * Text that somebody chose on GitHub: without control characters, cut short, and kept in its own direction. A `login`
 * is what tells look-alike names apart, so it is shown wherever a name is.
 */
export function Foreign({ text, login }: { text: string; login?: boolean }) {
	const clean = text.replace(UNSEEN, "");
	const points = Array.from(clean);
	const shown = points.length > SHOWN ? `${points.slice(0, SHOWN - 1).join("")}…` : clean;
	return (
		<bdi className="foreign" title={shown === clean ? undefined : clean}>
			{login ? `@${shown}` : shown}
		</bdi>
	);
}

/** Takes what the browser came back with out of the address, so that a reload says it only once. */
export function takeVisit(): Visit | undefined {
	const [path, search] = window.location.hash.split("?");
	const query = new URLSearchParams(search);
	const said = query.get("github");
	if (said === null) return;
	// Anybody can write an address: only what can be a GitHub username is repeated on the page.
	const named = query.get("login");
	const login = named !== null && LOGIN.test(named) ? named : undefined;
	query.delete("github");
	query.delete("login");
	const rest = query.size > 0 ? `?${query}` : "";
	window.history.replaceState(null, "", `${window.location.pathname}${path}${rest}`);
	const outcome = GITHUB_OUTCOMES.find(each => each === said);
	return outcome && { outcome, login };
}

/** Where a visit that starts here comes back to. */
export function back(): string | undefined {
	const { hash } = window.location;
	try {
		// The relay takes only its own page addresses, by the same rule.
		return hash ? operations["session.github"].input({ back: hash }).back : undefined;
	} catch {
		return;
	}
}

/** How a visit ended, when it did what was asked. */
export const DONE: Partial<Record<GithubOutcome, string>> = {
	linked: "Your GitHub account is linked. You can sign in with it from now on.",
	created: "The app is registered on GitHub.",
	installed: "The app is installed on the organization.",
};

/** Why a visit did not do what was asked, and what to do about it. `organization` is its name, when the relay says it. */
export function outcomeText({ outcome, login }: Visit, organization = "the organization"): string {
	const account = login ? `@${login}` : "That GitHub account";
	switch (outcome) {
		case "linked":
		case "created":
		case "installed":
			return DONE[outcome] ?? "";
		case "not_invited":
			return `${account} is not invited here. Ask whoever runs this relay to invite ${login ? `@${login}` : "your GitHub account"}, or sign in to GitHub with the account that was invited.`;
		case "invite_ended":
			return "Your invitation has ended. Ask whoever runs this relay to extend it.";
		case "cancelled":
			return "It was cancelled on GitHub, and nothing changed. Press the button to try again.";
		case "expired":
			return "That visit to GitHub took too long, was already used, or started in another browser. Press the button to try again.";
		case "not_member":
			return `${account} is not in ${organization}. Sign in to GitHub with the account that is, or ask an owner of ${organization} to add you.`;
		case "pending":
			return `You were invited to ${organization} and have not accepted yet. Accept the invitation on GitHub, then try again.`;
		case "suspended":
			return "You are suspended on this relay. Ask an admin to lift it.";
		case "removed":
			return "You were removed from this relay. Ask an admin to restore you.";
		case "taken":
			return "That GitHub account is linked to somebody else here. Sign in to GitHub as yourself, or ask an owner.";
		case "already_linked":
			return "You are linked to another GitHub account. An owner can unlink it first.";
		case "not_set_up":
			return "Sign-in with GitHub is not set up on this relay.";
		case "not_installed":
			return `The app is not installed on ${organization} yet. An owner installs it under Settings.`;
		case "waiting":
			return "The relay was restored from a backup and has not compared its members with GitHub since. Try again in a few minutes; an owner can come in with a one-time link.";
		case "unreachable":
			return "GitHub did not answer. Try again; if it goes on, an owner can come in with a one-time link.";
		case "app_refused":
			return "GitHub refused the relay’s app. An owner comes in with a one-time link and sets it up again under Settings.";
		case "wrong_organization":
			return `The app was registered under another account than ${organization}. Turn it off under Settings and set it up again.`;
		case "session_ended":
			return "The session that started this has ended. Sign in and start again.";
		case "rate_limited":
			return "Too many attempts. Wait a minute and try again.";
	}
}

interface GithubButtonProps {
	/** Asks the relay where to go. */
	start: () => Promise<{ url: string }>;
	children: ReactNode;
	className?: string;
	autoFocus?: boolean;
	disabled?: boolean;
	/** In a new tab, so that this one, and what is typed in it, stays; called once the tab is on its way. */
	aside?: () => void;
}

export function GithubButton({ start, children, className = "btn", autoFocus, disabled, aside }: GithubButtonProps) {
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const sent = useRef(false);
	const go = () => {
		if (sent.current) return;
		sent.current = true;
		setBusy(true);
		setProblem(undefined);
		// Opened while the press still counts, or the browser blocks it.
		const tab = aside ? window.open("", "_blank") : null;
		if (aside && !tab) {
			// Going there from this tab would lose what the new one was to keep.
			sent.current = false;
			setBusy(false);
			return setProblem("The browser blocked the new tab. Allow pop-ups for this page, then press again.");
		}
		if (tab) tab.opener = null;
		const stay = (message: string) => {
			tab?.close();
			sent.current = false;
			setBusy(false);
			setProblem(message);
		};
		start().then(
			({ url }) => {
				const to = followable(url);
				if (!to) return stay("The relay gave an address that is not a web address.");
				if (!tab) return window.location.assign(to);
				tab.location.replace(to);
				sent.current = false;
				setBusy(false);
				aside?.();
			},
			(cause: unknown) => stay(explain(cause)),
		);
	};
	return (
		<>
			<button type="button" className={className} onClick={go} disabled={busy || disabled} autoFocus={autoFocus}>
				{busy ? "Going to GitHub…" : children}
			</button>
			{problem && <Failed message={problem} />}
		</>
	);
}
