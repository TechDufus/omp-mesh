/**
 * A day is the number of days since 1970 of a date in the relay's one time zone, so that days are compared and counted
 * as numbers whatever their length: the day summer time begins has 23 hours.
 */
import { DAY } from "@omp-mesh/protocol";

/** Every zone's offset, and every change of it, falls on a quarter hour. */
const QUARTER_MS = 15 * 60_000;

/** The zone's own name, or undefined when there is no such zone. */
export function zoneName(zone: string): string | undefined {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

export class Calendar {
	readonly zone: string;
	#format: Intl.DateTimeFormat;
	#quarter = Number.NaN;
	#day = 0;

	constructor(zone: string) {
		this.zone = zone;
		this.#format = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" });
	}

	dayOf(ms: number): number {
		const quarter = Math.floor(ms / QUARTER_MS);
		if (quarter !== this.#quarter) {
			const parts: Record<string, number> = {};
			for (const { type, value } of this.#format.formatToParts(ms)) parts[type] = Number(value);
			this.#day = Date.UTC(parts.year, parts.month - 1, parts.day) / DAY;
			this.#quarter = quarter;
		}
		return this.#day;
	}
}

/** `YYYY-MM-DD`. */
export const dateOf = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);

/** The day a `YYYY-MM-DD` names, or undefined when there is no such date. */
export function dayOfDate(date: string): number | undefined {
	const day = Date.parse(`${date}T00:00:00Z`) / DAY;
	return Number.isInteger(day) && dateOf(day) === date ? day : undefined;
}

/** The first day of the month `months` before the one `day` is in. */
export function monthStart(day: number, months = 0): number {
	const date = new Date(day * DAY);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1) / DAY;
}
