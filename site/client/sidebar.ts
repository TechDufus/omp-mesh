/** Above this width the navigation is a column, not a drawer; `styles/docs.css` uses the same number. */
const WIDE = "(min-width: 901px)";

/** What the browser's popover does not do for the drawer: keep the keyboard in it, and close it when the screen grows. */
export function initSidebar(): void {
	const nav = document.getElementById("doc-nav");
	if (!nav) return;
	const behind = document.querySelectorAll<HTMLElement>(".topbar, .doc-bar, .doc-main, .doc-toc");
	const current = nav.querySelector<HTMLElement>('[aria-current="page"]');

	// The rest becomes inert once the drawer is open, and is freed before it closes, so that the focus can return to it.
	nav.addEventListener("toggle", () => {
		if (!nav.matches(":popover-open")) return;
		for (const element of behind) element.inert = true;
		current?.focus();
	});
	nav.addEventListener("beforetoggle", event => {
		if ((event as ToggleEvent).newState === "open") return;
		for (const element of behind) element.inert = false;
	});

	const wide = window.matchMedia(WIDE);
	wide.addEventListener("change", () => {
		if (wide.matches && nav.matches(":popover-open")) nav.hidePopover();
	});
	// A column shorter than its list opens with the current page in sight.
	if (wide.matches && current && current.offsetTop > nav.clientHeight - 80) nav.scrollTop = current.offsetTop - nav.clientHeight / 2;
}
