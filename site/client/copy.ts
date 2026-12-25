const COPIED_MS = 2000;

async function copy(button: HTMLElement): Promise<void> {
	const url = button.dataset.copyUrl;
	if (url !== undefined) {
		// The clipboard is asked at once, with the file still on its way: a browser only allows it while the click is fresh.
		const text = fetch(url).then(async response => {
			if (!response.ok) throw new Error(`${url}: ${response.status}`);
			return new Blob([await response.text()], { type: "text/plain" });
		});
		await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
		return;
	}
	const text = button.dataset.copyText ?? button.closest(".code, .command")?.querySelector("code")?.textContent;
	if (!text) throw new Error("nothing to copy");
	await navigator.clipboard.writeText(text);
}

/** `<button data-copy>` copies `data-copy-text`, the file at `data-copy-url`, or the code box around it. */
export function initCopy(): void {
	const status = document.createElement("p");
	status.className = "visually-hidden";
	status.setAttribute("role", "status");
	document.body.append(status);
	const timers = new WeakMap<HTMLElement, number>();

	document.addEventListener("click", event => {
		const button = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-copy]") : null;
		if (!button) return;
		copy(button).then(
			() => {
				window.clearTimeout(timers.get(button));
				button.dataset.copied = "true";
				status.textContent = "Copied";
				timers.set(
					button,
					window.setTimeout(() => {
						delete button.dataset.copied;
						status.textContent = "";
					}, COPIED_MS),
				);
			},
			() => {
				status.textContent = "Could not copy";
			},
		);
	});
}
