// Times as the reader's browser writes them, in words.
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const MOMENT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function day(at: number): string {
	return DAY.format(at);
}

export function moment(at: number): string {
	return MOMENT.format(at);
}

/** `just now`, `5 min ago`, `3 h ago`, then the date. */
export function ago(at: number, now = Date.now()): string {
	const seconds = Math.round((now - at) / 1000);
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
	return day(at);
}

export function size(bytes: number): string {
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function duration(seconds: number): string {
	if (seconds < 60) return `${seconds} s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`;
	return `${Math.floor(seconds / 86_400)} days`;
}
