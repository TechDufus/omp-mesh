import { ApiError, type Me } from "@omp-mesh/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Boundary } from "../kit/Boundary";
import { Failed, Loading } from "../kit/states";
import { AuditPage } from "../pages/audit";
import { DeliveriesPage } from "../pages/deliveries";
import { HealthPage } from "../pages/health";
import { KeysPage } from "../pages/keys";
import { MachinesPage } from "../pages/machines";
import { MePage } from "../pages/me";
import { MetricsPage } from "../pages/metrics";
import { OverviewPage } from "../pages/overview";
import { PeoplePage } from "../pages/people";
import { PersonPage } from "../pages/person";
import { ProjectPage } from "../pages/project";
import { ProjectsPage } from "../pages/projects";
import { SettingsPage } from "../pages/settings";
import { TeamPage } from "../pages/team";
import { TeamsPage } from "../pages/teams";
import { Mark } from "./Mark";
import { parseRoute, type Route, useHash } from "./route";
import { Shell } from "./Shell";
import { SessionEnded, SignedOut, SignInAgain } from "./SignIn";
import { api, cameBack, explain, notify, offerLink, signedIn, signedOut, unreachable, useStore } from "./store";

/**
 * Asks the relay who is here. Opening a one-time link does not use it up, since a browser may open an address in more
 * than one document, as prefetchers and link scanners do: it is sent only by the button. An owner whose sign-in is still
 * fresh needs neither, and the token is dropped.
 */
export function loadSession(token?: string): void {
	api("me.get", {}).then(
		me => (token === undefined || (me.role === "owner" && me.fresh_until > Date.now()) ? signedIn(me) : offerLink(token, me)),
		(cause: unknown) => {
			if (!(cause instanceof ApiError)) return unreachable(token);
			if (token === undefined) return signedOut();
			offerLink(token);
		},
	);
}

/** The one card shown to whoever is not in yet. */
function Door({ children }: { children: ReactNode }) {
	return (
		<>
			<div className="ambient" aria-hidden="true" />
			<main className="door">
				<div className="door-mark">
					<Mark />
					<span>omp / mesh</span>
				</div>
				{children}
			</main>
		</>
	);
}

function LinkDoor({ token, me }: { token: string; me?: Me }) {
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	// Set at once, before the button is drawn disabled: a double click sends once.
	const sent = useRef(false);
	const open = () => {
		if (sent.current) return;
		sent.current = true;
		setBusy(true);
		setProblem(undefined);
		api("session.open", { token }).then(me => {
			// What an earlier visit to GitHub said no longer matters.
			cameBack(undefined);
			signedIn(me);
		}, (cause: unknown) => {
			if (cause instanceof ApiError && cause.code === "unauthorized") {
				// The link is no good any more. A browser that already is in stays in.
				const why = explain(cause);
				return api("me.get", {}).then(
					still => {
						signedIn(still);
						notify(why);
					},
					() => signedOut(why),
				);
			}
			// It was not used up, so it may be sent again.
			sent.current = false;
			setBusy(false);
			setProblem(explain(cause));
		});
	};
	return (
		<>
			<h1>Sign in to omp-mesh as owner</h1>
			{me && (
				<p>
					You are signed in as <strong>{me.name}</strong>. This link signs you in afresh.
				</p>
			)}
			<p className="muted">The link works once, and for a minute from when it was printed.</p>
			{problem && <Failed message={problem} />}
			<div className="actions">
				<button type="button" className="btn btn-primary" onClick={open} disabled={busy} autoFocus>
					{busy ? "Signing in…" : "Sign in"}
				</button>
			</div>
		</>
	);
}

export function App() {
	const session = useStore("session");
	// Keyed by the person: somebody else signing in keeps nothing of what was on screen.
	if (session.status === "in") return <Console key={session.me.id} me={session.me} ended={session.ended} />;
	return (
		<Door>
			{session.status === "loading" && <Loading rows={3} />}
			{session.status === "link" && <LinkDoor key={session.token} token={session.token} me={session.me} />}
			{session.status === "unreachable" && (
				<>
					<h1>The relay is not answering</h1>
					<p>Check that it is running on its machine.</p>
					<div className="actions">
						<button type="button" className="btn btn-primary" onClick={() => loadSession(session.token)}>
							Try again
						</button>
					</div>
				</>
			)}
			{session.status === "out" && <SignedOut why={session.why} />}
		</Door>
	);
}

/** The pages that show numbers over a period, which the bar at the top then chooses. */
function hasPeriod({ page, id }: Route, admin: boolean): boolean {
	if (page === "overview" || page === "metrics" || page === "me") return true;
	if (page === "people") return true;
	return (page === "teams" || page === "projects") && id !== undefined && admin;
}

function Console({ me, ended }: { me: Me; ended?: string }) {
	const hash = useHash();
	const stale = useStore("stale");
	const admin = me.role !== "member";
	const named = parseRoute(hash);
	// A member has their own page and the projects they are on.
	const allowed = named && (admin || named.page === "me" || (named.page === "projects" && named.id !== undefined));
	const route: Route = allowed ? named : { page: admin ? "overview" : "me", query: new URLSearchParams() };

	// On every address: two pages in a row that may not be shown are both sent on.
	useEffect(() => {
		if (!allowed) window.history.replaceState(null, "", `#/${route.page}`);
	}, [hash, allowed, route.page]);

	return (
		<Shell me={me} page={route.page} path={`${route.page}/${route.id ?? ""}`} period={hasPeriod(route, admin)}>
			<Boundary key={`${route.page}/${route.id ?? ""}`}>
				<Page route={route} me={me} />
			</Boundary>
			{stale && !ended && <SignInAgain me={me} />}
			{ended && <SessionEnded why={ended} />}
		</Shell>
	);
}

function Page({ route, me }: { route: Route; me: Me }) {
	const { page, id, query } = route;
	switch (page) {
		case "overview":
			return <OverviewPage me={me} />;
		case "metrics":
			return <MetricsPage query={query} />;
		case "people":
			return id ? <PersonPage key={id} id={id} me={me} /> : <PeoplePage me={me} />;
		case "teams":
			return id ? <TeamPage key={id} id={id} me={me} /> : <TeamsPage />;
		case "projects":
			return id ? <ProjectPage key={id} id={id} me={me} /> : <ProjectsPage />;
		case "machines":
			return <MachinesPage me={me} />;
		case "deliveries":
			return <DeliveriesPage />;
		case "audit":
			return <AuditPage query={query} />;
		case "keys":
			return <KeysPage me={me} />;
		case "health":
			return <HealthPage me={me} />;
		case "settings":
			return <SettingsPage me={me} />;
		case "me":
			return <MePage me={me} />;
	}
}
