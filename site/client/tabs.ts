/** Tabs as in the ARIA patterns: arrow keys move, and what is chosen is shown at once. Tells its panel with `tab-shown`. */
export function initTabs(): void {
	for (const list of document.querySelectorAll<HTMLElement>('[role="tablist"]')) {
		const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
		const show = (chosen: HTMLButtonElement, focus: boolean) => {
			for (const tab of tabs) {
				const on = tab === chosen;
				const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
				tab.setAttribute("aria-selected", String(on));
				tab.tabIndex = on ? 0 : -1;
				if (!panel) continue;
				const was = panel.dataset.active === "true";
				panel.dataset.active = String(on);
				if (on !== was) panel.dispatchEvent(new CustomEvent("tab-shown", { detail: on }));
			}
			if (focus) chosen.focus();
		};
		list.addEventListener("click", event => {
			const tab = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[role="tab"]') : null;
			if (tab) show(tab, false);
		});
		list.addEventListener("keydown", event => {
			const at = tabs.findIndex(tab => tab === document.activeElement);
			const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
			const next = to === undefined || at < 0 ? undefined : tabs[(to + tabs.length) % tabs.length];
			if (!next) return;
			event.preventDefault();
			show(next, true);
		});
	}
}
