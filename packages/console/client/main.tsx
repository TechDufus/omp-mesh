import { LINK_FRAGMENT } from "@omp-mesh/api";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { heardVisit } from "./app/github";
import { api, loadSession, recheck, tabs } from "./app/store";
import "./kit/styles.css";

/**
 * The token of a one-time link is in the fragment, which never reaches a server. It is taken out of the address at once,
 * so that it is neither kept in the history nor copied along.
 */
function takeLink(): string | undefined {
	const token = new URLSearchParams(window.location.hash.slice(1)).get(LINK_FRAGMENT);
	if (token === null) return;
	window.history.replaceState(null, "", window.location.pathname);
	return token;
}

loadSession(takeLink());

tabs.onmessage = recheck;
document.addEventListener("visibilitychange", () => document.hidden || recheck());
// A page the browser kept whole, and shows again on going back, still holds what was on it before signing out.
window.addEventListener("pageshow", event => event.persisted && window.location.reload());
// How a visit to GitHub ended is told by the relay, once, to the browser that made it; no address can say it.
api("session.visit", {}).then(
	({ outcome, login }) => outcome && heardVisit({ outcome, login }),
	() => {},
);
// A second link opened in the same tab changes only the fragment.
window.addEventListener("hashchange", () => {
	const token = takeLink();
	if (token !== undefined) loadSession(token);
});
createRoot(document.getElementById("root")!).render(<App />);
