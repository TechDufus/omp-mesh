import { STORAGE_THEME } from "../config";

/** The switch between the dark theme everybody starts with and the light one. `pages/Document.tsx` applies it before first paint. */
export function initTheme(): void {
	const toggle = document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
	if (!toggle) return;
	const html = document.documentElement;
	const show = (light: boolean) => {
		html.dataset.theme = light ? "light" : "dark";
		toggle.setAttribute("aria-pressed", String(light));
		const color = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
		if (color) color.content = light ? "#fafaf9" : "#000000";
	};
	show(html.dataset.theme === "light");
	toggle.addEventListener("click", () => {
		const light = html.dataset.theme !== "light";
		show(light);
		try {
			localStorage.setItem(STORAGE_THEME, light ? "light" : "dark");
		} catch {
			// Storage can be unavailable (private mode); the choice still holds for this page.
		}
	});
	// A page that comes back from the browser's memory missed what was chosen meanwhile.
	window.addEventListener("pageshow", event => {
		if (!event.persisted) return;
		try {
			show(localStorage.getItem(STORAGE_THEME) === "light");
		} catch {}
	});
}
