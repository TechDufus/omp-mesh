/** A report of numbers as a CSV table. Its columns are named as the JSON names them. */
import { type MetricsReport, type MetricsTable, modelNumbers, numbers } from "@omp-mesh/api";

type Cell = string | number | boolean | undefined;

const COUNTS = Object.keys(numbers.shape) as (keyof typeof numbers.shape)[];
const MODEL = Object.keys(modelNumbers.shape) as (keyof typeof modelNumbers.shape)[];

const stamp = (at: number | undefined): string | undefined => (at === undefined ? undefined : new Date(at).toISOString());

function rows(header: readonly string[], lines: Cell[][]): string {
	const cell = (value: Cell): string => {
		let text = value === undefined ? "" : String(value);
		// A spreadsheet runs a cell that starts so as a formula; after an apostrophe it is text.
		if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
		return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	};
	return [header, ...lines].map(line => `${line.map(cell).join(",")}\r\n`).join("");
}

function reportCsv(report: MetricsReport, groupBy: unknown): string {
	switch (groupBy) {
		case "model":
			return rows(
				MODEL,
				report.models.map(model => MODEL.map(key => model[key])),
			);
		case "tool":
		case "agent":
			return rows(
				["kind", "n"],
				(groupBy === "tool" ? report.tools : report.agents).map(each => [each.kind, each.n]),
			);
		case "project":
			return rows(
				["id", "name", ...COUNTS],
				report.projects.map(project => [project.id, project.name, ...COUNTS.map(key => project[key])]),
			);
		default: {
			// When somebody first and last typed is told only of one person.
			const own = report.of.kind === "person";
			return rows(
				["date", ...(own ? ["first_at", "last_at"] : []), ...COUNTS],
				report.days.map(day => [day.date, ...(own ? [stamp(day.first_at), stamp(day.last_at)] : []), ...COUNTS.map(key => day[key])]),
			);
		}
	}
}

export function csvOf(output: MetricsReport | MetricsTable, groupBy: unknown): string {
	if (!("rows" in output)) return reportCsv(output, groupBy);
	return rows(
		["id", "name", "active_days", "last_at", ...COUNTS, ...COUNTS.map(key => `before_${key}`)],
		output.rows.map(row => [row.id, row.name, row.active_days, stamp(row.last_at), ...COUNTS.map(key => row.totals[key]), ...COUNTS.map(key => row.before[key])]),
	);
}
