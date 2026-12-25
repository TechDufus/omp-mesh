import { STORAGE_THEME } from "../config";

/** The switch between the dark theme everybody starts with and the light one. `pages/Document.tsx` applies it before first paint. */
export function initTheme(): void {
	const toggle = document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
	if (!toggle) return;
	const html = document.documentElement;
	toggle.setAttribute("aria-pressed", String(html.dataset.theme === "light"));
	toggle.addEventListener("click", () => {
		const light = html.dataset.theme !== "light";
		html.dataset.theme = light ? "light" : "dark";
		toggle.setAttribute("aria-pressed", String(light));
		const color = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
		if (color) color.content = light ? "#fafaf9" : "#000000";
		try {
			localStorage.setItem(STORAGE_THEME, html.dataset.theme);
		} catch {
			// Storage can be unavailable (private mode); the choice still holds for this page.
		}
	});
}
