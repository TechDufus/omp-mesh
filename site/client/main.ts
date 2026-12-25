import { initCode } from "./code";
import { initCopy } from "./copy";
import { initSearch } from "./search";
import { initSidebar } from "./sidebar";
import { initTheme } from "./theme";
import { initToc } from "./toc";

initTheme();
initSidebar();
initCode();
initCopy();
initSearch();
initToc();
// The sky and everything else only the landing page has, in a file of its own.
if (document.body.dataset.kind === "landing") {
	// Without its script the page shows everything at once, as without any.
	import("./landing").catch(() => delete document.documentElement.dataset.js);
}
