import type { SearchEntry } from "../search";

const MAX_RESULTS = 12;
const SNIPPET_CHARS = 140;

function score(entry: SearchEntry, terms: string[]): number {
	const h = entry.h.toLowerCase();
	const p = entry.p.toLowerCase();
	const x = entry.x.toLowerCase();
	let total = h.startsWith(terms[0]!) ? 2 : 0;
	for (const term of terms) {
		if (h.includes(term)) total += 8;
		if (p.includes(term)) total += 4;
		if (x.includes(term)) total += 1;
	}
	return total;
}

/** Entries that hold every term somewhere, ranked by where; ties keep the order of the documentation. */
function search(entries: SearchEntry[], terms: string[]): SearchEntry[] {
	return entries
		.filter(entry => {
			const all = `${entry.h} ${entry.p} ${entry.x}`.toLowerCase();
			return terms.every(term => all.includes(term));
		})
		.map(entry => ({ entry, score: score(entry, terms) }))
		.sort((a, b) => b.score - a.score)
		.slice(0, MAX_RESULTS)
		.map(found => found.entry);
}

/** About 140 characters of `text` around the first term, each term in a `<mark>`. */
function snippet(text: string, terms: string[]): (string | HTMLElement)[] {
	const lower = text.toLowerCase();
	const found = terms.map(term => lower.indexOf(term)).filter(at => at !== -1);
	const start = found.length === 0 ? 0 : Math.max(0, Math.min(...found) - SNIPPET_CHARS / 3);
	const end = Math.min(text.length, start + SNIPPET_CHARS);
	const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
	const parts: (string | HTMLElement)[] = text
		.slice(start, end)
		.split(pattern)
		.map((part, i) => {
			if (i % 2 === 0) return part;
			const mark = document.createElement("mark");
			mark.textContent = part;
			return mark;
		});
	return [start > 0 ? "…" : "", ...parts, end < text.length ? "…" : ""];
}

export function initSearch(): void {
	const dialog = document.querySelector<HTMLDialogElement>("dialog[data-search]");
	if (!dialog) return;
	const input = dialog.querySelector("input")!;
	const list = dialog.querySelector<HTMLElement>('[role="listbox"]')!;
	const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
	const root = document.documentElement.dataset.root!;
	let entries: Promise<SearchEntry[]> | undefined;
	let selected = 0;
	let generation = 0;

	function select(index: number): void {
		const options = list.children;
		if (options.length === 0) {
			input.removeAttribute("aria-activedescendant");
			return;
		}
		selected = (index + options.length) % options.length;
		for (let i = 0; i < options.length; i++) options[i]!.setAttribute("aria-selected", String(i === selected));
		input.setAttribute("aria-activedescendant", options[selected]!.id);
		options[selected]!.scrollIntoView({ block: "nearest" });
	}

	function show(found: SearchEntry[], terms: string[], message: string): void {
		status.textContent = message;
		list.replaceChildren(
			...found.map((entry, i) => {
				const option = document.createElement("li");
				option.id = `search-result-${i}`;
				option.setAttribute("role", "option");
				const link = document.createElement("a");
				link.href = root + entry.u;
				link.tabIndex = -1;
				const title = document.createElement("span");
				title.className = "search-title";
				title.textContent = entry.h ? `${entry.p} › ${entry.h}` : entry.p;
				const text = document.createElement("span");
				text.className = "search-snippet";
				text.append(...snippet(entry.x, terms));
				link.append(title, text);
				option.append(link);
				return option;
			}),
		);
		select(0);
	}

	async function update(): Promise<void> {
		const query = input.value.trim();
		const mine = ++generation;
		if (query === "") return show([], [], "Type to search the docs");
		entries ??= fetch(root + "search.json").then(response => {
			if (!response.ok) throw new Error(`search.json: ${response.status}`);
			return response.json() as Promise<SearchEntry[]>;
		});
		let loaded: SearchEntry[];
		try {
			loaded = await entries;
		} catch {
			entries = undefined;
			if (mine === generation) show([], [], "Search is unavailable");
			return;
		}
		if (mine !== generation) return;
		const terms = query.toLowerCase().split(/\s+/);
		const found = search(loaded, terms);
		show(found, terms, found.length === 0 ? `No results for “${query}”` : "");
	}

	function open(): void {
		dialog!.showModal();
		input.select();
		void update();
	}

	document.addEventListener("click", event => {
		if (event.target instanceof Element && event.target.closest("[data-search-open]")) open();
	});

	document.addEventListener("keydown", event => {
		const command = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k";
		const typing = event.target instanceof HTMLElement && (event.target.matches("input, textarea, select") || event.target.isContentEditable);
		const slash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !typing;
		if (!command && !slash) return;
		event.preventDefault();
		if (!dialog.open) open();
		else if (command) dialog.close();
	});

	input.addEventListener("keydown", event => {
		if (event.key === "ArrowDown") select(selected + 1);
		else if (event.key === "ArrowUp") select(selected - 1);
		else if (event.key === "Enter") list.children[selected]?.querySelector("a")?.click();
		// Chrome and Firefox would only empty the field, and close with a second one.
		else if (event.key === "Escape") dialog.close();
		else return;
		event.preventDefault();
	});
	input.addEventListener("input", () => void update());

	dialog.addEventListener("click", event => {
		// The dialog itself is only hit on its backdrop. A result on this page only changes the hash, so close for it too.
		if (event.target === dialog || (event.target instanceof Element && event.target.closest("a, [data-search-close]"))) dialog.close();
	});
}
