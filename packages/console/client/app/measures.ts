// Every number the relay counts, in the words the console uses for it. One list, so that a number is called and
// explained the same way on every page; the compiler refuses a number without words.
import type { MetricsNumbers } from "@omp-mesh/api";

export type Unit = "count" | "time" | "tokens" | "money";
export type Measure = keyof MetricsNumbers;
export type Group = "Work" | "Where it stopped" | "Messages" | "Models and tools";

interface Words {
	label: string;
	unit: Unit;
	group: Group;
	/** What it is, and what it is not. */
	about: string;
}

export const MEASURES = {
	prompts: { label: "Prompts received", unit: "count", group: "Work", about: "Commands are not counted." },
	runs: { label: "Runs", unit: "count", group: "Work", about: "Runs of the main agent that ended." },
	run_s: { label: "Time a run was open", unit: "time", group: "Work", about: "Main agent only. Waiting for an approval counts." },
	conversations: { label: "New conversations", unit: "count", group: "Work", about: "Conversations first used in the period." },
	open_s: { label: "Time with a conversation open", unit: "time", group: "Work", about: "An idle open laptop counts. Not working time." },
	held: { label: "Messages held", unit: "count", group: "Where it stopped", about: "They waited for their recipient to type, or for a limit to have room." },
	refused: { label: "Messages refused", unit: "count", group: "Where it stopped", about: "They were not accepted." },
	limits: { label: "Limits reached", unit: "count", group: "Where it stopped", about: "Sends or runs a limit stopped." },
	secrets: { label: "Secrets stopped", unit: "count", group: "Where it stopped", about: "Sends stopped because they held a secret." },
	gated: { label: "Tool calls blocked", unit: "count", group: "Where it stopped", about: "Their person turned them down when asked. Newer plugins do not ask, so they count none." },
	expired: { label: "Messages expired", unit: "count", group: "Where it stopped", about: "Sent, and nobody’s conversation took them in time." },
	sent: { label: "Messages sent to others", unit: "count", group: "Messages", about: "Between one person’s own machines nothing is counted." },
	received: { label: "Messages from others", unit: "count", group: "Messages", about: "Delivered to a conversation. Not the same as read. Between one person’s own machines nothing is counted." },
	got_reply: { label: "Got a reply", unit: "count", group: "Messages", about: "Messages to others that were replied to." },
	started_by_message: { label: "Runs a message started", unit: "count", group: "Messages", about: "" },
	joined_by_message: { label: "Runs a message joined", unit: "count", group: "Messages", about: "An upper bound: a run cannot be split." },
	same_issue: { label: "Same issue detected", unit: "count", group: "Messages", about: "Somebody else was on it too, guessed from branch names." },
	cost_microusd: { label: "Estimated cost", unit: "money", group: "Models and tools", about: "At list price. Not the invoice." },
	unpriced_calls: { label: "Calls without a price", unit: "count", group: "Models and tools", about: "Left out of the estimate." },
	calls: { label: "Model calls", unit: "count", group: "Models and tools", about: "Calls omp reports. The advisor’s cannot be seen." },
	input_tokens: { label: "Input tokens", unit: "tokens", group: "Models and tools", about: "" },
	output_tokens: { label: "Output tokens", unit: "tokens", group: "Models and tools", about: "" },
	cache_read_tokens: { label: "Cache read tokens", unit: "tokens", group: "Models and tools", about: "" },
	cache_write_tokens: { label: "Cache write tokens", unit: "tokens", group: "Models and tools", about: "" },
	tool_calls: { label: "Tool calls", unit: "count", group: "Models and tools", about: "Calls omp reports. Shells inside eval are not seen." },
	subagents: { label: "Subagents", unit: "count", group: "Models and tools", about: "" },
} as const satisfies Record<Measure, Words>;

export const MEASURE_KEYS = Object.keys(MEASURES) as Measure[];
export const GROUPS: readonly Group[] = ["Work", "Where it stopped", "Messages", "Models and tools"];

/** The numbers that say something waited or was turned down. */
export const STUCK: readonly Measure[] = ["held", "refused", "expired", "limits", "secrets", "gated"];

export const tokensOf = (n: Pick<MetricsNumbers, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">): number =>
	n.input_tokens + n.output_tokens + n.cache_read_tokens + n.cache_write_tokens;

const WHOLE = new Intl.NumberFormat("en-GB");
const SHORT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const DOLLARS_SHORT = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });

export function amount(value: number, unit: Unit): string {
	if (unit === "money") {
		if (value > 0 && value < 10_000) return "<$0.01";
		return DOLLARS.format(value / 1_000_000);
	}
	if (unit === "time") {
		if (value < 60) return `${value} s`;
		const minutes = Math.round(value / 60);
		return minutes < 60 ? `${minutes} min` : `${WHOLE.format(Math.floor(minutes / 60))} h ${minutes % 60} min`;
	}
	return unit === "tokens" && value >= 10_000 ? SHORT.format(value) : WHOLE.format(value);
}

/** Short enough for the axis of a chart. */
export function axisAmount(value: number, unit: Unit): string {
	if (unit === "money") return DOLLARS_SHORT.format(value / 1_000_000);
	if (unit === "time") return value === 0 ? "0" : value < 3600 ? `${Math.round(value / 60)} min` : `${SHORT.format(value / 3600)} h`;
	return SHORT.format(value);
}

/** A cost of nothing where calls have no price is not zero but unknown. */
export function cost(n: Pick<MetricsNumbers, "cost_microusd" | "unpriced_calls">): string {
	return n.cost_microusd === 0 && n.unpriced_calls > 0 ? "Unknown" : amount(n.cost_microusd, "money");
}

export function value(n: MetricsNumbers, measure: Measure): string {
	return measure === "cost_microusd" ? cost(n) : amount(n[measure], MEASURES[measure].unit);
}

/** Against the period before, in words; more is not better, so nothing is colored. */
export function change(now: number, before: number): { text: string; direction: "up" | "down" | "same" } {
	if (now === before) return { text: "no change", direction: "same" };
	if (before === 0) return { text: "none before", direction: "up" };
	const percent = Math.round(((now - before) / before) * 100);
	if (percent === 0) return { text: "about the same", direction: "same" };
	return { text: `${percent > 0 ? "+" : "−"}${WHOLE.format(Math.abs(percent))}%`, direction: percent > 0 ? "up" : "down" };
}

/** Whether nothing at all was counted: not the same as a measured zero. */
export function nothing(n: MetricsNumbers): boolean {
	return MEASURE_KEYS.every(key => n[key] === 0);
}
