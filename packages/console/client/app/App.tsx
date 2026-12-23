import { ApiError, type Me } from "@omp-mesh/api";
import { useEffect } from "react";
import { Banner, Loading } from "../kit/states";
import { AuditPage } from "../pages/audit";
import { DeliveriesPage } from "../pages/deliveries";
import { HealthPage } from "../pages/health";
import { KeysPage } from "../pages/keys";
import { MachinesPage } from "../pages/machines";
import { MePage } from "../pages/me";
import { OverviewPage } from "../pages/overview";
import { PeoplePage } from "../pages/people";
import { PersonPage } from "../pages/person";
import { ProjectPage } from "../pages/project";
import { ProjectsPage } from "../pages/projects";
import { SettingsPage } from "../pages/settings";
import { TeamPage } from "../pages/team";
import { TeamsPage } from "../pages/teams";
import { parseRoute, type Route, useHash } from "./route";
import { Shell } from "./Shell";
import { api, explain, signedIn, signedOut, unreachable, useStore } from "./store";

/** Where the first letters of the last link sent are kept: enough to know it again, too few to use. */
const SENT_LINK = "omp-mesh-link-sent";

/**
 * Asks the relay who is here; with the token of a one-time link, signs in first. A link is sent once: a reload, a
 * restored tab or a second pane that opens it again only asks who is here, and leaves no refused attempt behind.
 */
export function loadSession(token?: string): void {
	const mark = token?.slice(0, 8);
	const spent = mark !== undefined && localStorage.getItem(SENT_LINK) === mark;
	if (mark !== undefined) localStorage.setItem(SENT_LINK, mark);
	const asked = token === undefined || spent ? api("me.get", {}) : api("session.open", { token });
	asked.then(signedIn, (cause: unknown) => {
		if (!(cause instanceof ApiError)) {
			// It never arrived, so it may still be sent.
			if (!spent) localStorage.removeItem(SENT_LINK);
			return unreachable();
		}
		if (spent) return signedOut("That link was already used. A link works once.");
		if (token === undefined) return signedOut();
		// A link that no longer works does not sign out a browser that already is in.
		api("me.get", {}).then(signedIn, () => signedOut(explain(cause)));
	});
}

export function App() {
	const session = useStore("session");
	if (session.status === "in") return <Console me={session.me} />;
	return (
		<main className="door">
			{session.status === "loading" && <Loading rows={3} />}
			{session.status === "unreachable" && (
				<>
					<h1>The relay is not answering</h1>
					<p>Check that it is running on its machine.</p>
					<div className="actions">
						<button type="button" className="btn btn-primary" onClick={() => loadSession()}>
							Try again
						</button>
					</div>
				</>
			)}
			{session.status === "out" && (
				<>
					<h1>Open the console from the relay’s machine</h1>
					{session.why && (
						<div role="status">
							<Banner tone="note">{session.why}</Banner>
						</div>
					)}
					<p>Run this on the computer the relay runs on, then open the link it prints:</p>
					<pre>omp-mesh-relay console</pre>
					<p className="muted">
						The link works once, for one minute. The first time, add your name, which makes you the owner: <code>omp-mesh-relay console alice</code>
					</p>
				</>
			)}
		</main>
	);
}

function Console({ me }: { me: Me }) {
	const hash = useHash();
	const admin = me.role !== "member";
	const named = parseRoute(hash);
	// A member has their own page and the projects they are on.
	const allowed = named && (admin || named.page === "me" || (named.page === "projects" && named.id !== undefined));
	const route: Route = allowed ? named : { page: admin ? "overview" : "me", query: new URLSearchParams() };

	useEffect(() => {
		if (!allowed) window.history.replaceState(null, "", `#/${route.page}`);
	}, [allowed, route.page]);

	return (
		<Shell me={me} page={route.page} path={`${route.page}/${route.id ?? ""}`}>
			<Page route={route} me={me} />
		</Shell>
	);
}

function Page({ route, me }: { route: Route; me: Me }) {
	const { page, id, query } = route;
	switch (page) {
		case "overview":
			return <OverviewPage me={me} />;
		case "people":
			return id ? <PersonPage key={id} id={id} me={me} /> : <PeoplePage />;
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
