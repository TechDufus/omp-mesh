/** Code that is wider than its box can be scrolled with the keyboard, too; a box that shows all of it is no stop on the way. */
export function initCode(): void {
	const mark = () => {
		for (const box of document.querySelectorAll<HTMLElement>(".code pre")) {
			if (box.scrollWidth > box.clientWidth) box.tabIndex = 0;
			else box.removeAttribute("tabindex");
		}
	};
	mark();
	addEventListener("resize", mark);
	// The type arrives after the text.
	void document.fonts.ready.then(mark);
}
