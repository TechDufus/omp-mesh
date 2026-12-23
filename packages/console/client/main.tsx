import { LINK_FRAGMENT } from "@omp-mesh/api";
import { createRoot } from "react-dom/client";
import { App, loadSession } from "./app/App";
import { DONE, takeVisit } from "./app/github";
import { cameBack, notify } from "./app/store";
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
const visit = takeVisit();
if (visit !== undefined) {
	const done = DONE[visit.outcome];
	if (done) notify(done);
	else cameBack(visit);
}
// A second link opened in the same tab changes only the fragment.
window.addEventListener("hashchange", () => {
	const token = takeLink();
	if (token !== undefined) loadSession(token);
});
createRoot(document.getElementById("root")!).render(<App />);
