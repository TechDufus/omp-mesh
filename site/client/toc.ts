/** Marks the section being read in the contents on the right. */
export function initToc(): void {
	const toc = document.querySelector<HTMLElement>(".doc-toc");
	if (!toc) return;
	const sections = Array.from(toc.querySelectorAll("a"), link => ({ link, heading: document.getElementById(link.getAttribute("href")!.slice(1))! }));
	let current: HTMLAnchorElement | undefined;
	let queued = false;

	// The current section is the last heading above the line where an anchor jump puts it. Read from the layout on each
	// scroll: an IntersectionObserver misses a jump that carries headings across without any of them landing in its band.
	const line = (Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0) + 8;

	function update(): void {
		queued = false;
		let next: HTMLAnchorElement | undefined;
		for (const { link, heading } of sections) {
			if (heading.getBoundingClientRect().top > line) break;
			next = link;
		}
		if (next === current) return;
		current?.removeAttribute("aria-current");
		current = next;
		if (!next) return;
		next.setAttribute("aria-current", "location");
		// Long contents scroll on their own: keep the current entry inside them without scrolling the page.
		const box = toc!.getBoundingClientRect();
		const row = next.getBoundingClientRect();
		if (row.top < box.top) toc!.scrollTop += row.top - box.top - 24;
		else if (row.bottom > box.bottom) toc!.scrollTop += row.bottom - box.bottom + 24;
	}

	window.addEventListener(
		"scroll",
		() => {
			if (queued) return;
			queued = true;
			window.requestAnimationFrame(update);
		},
		{ passive: true },
	);
	update();
}
