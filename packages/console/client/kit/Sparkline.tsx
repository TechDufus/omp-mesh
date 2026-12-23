// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: stretched by its viewBox instead of measured, and a day without a number breaks the line.

const HEIGHT = 28;

/** A trend without axes, for a figure or a table cell. Whatever it shows is said in numbers beside it. */
export function Sparkline({ values, color = "var(--series-1)", size }: { values: readonly (number | null)[]; color?: string; size?: "cell" }) {
	let highest = 0;
	for (const value of values) highest = Math.max(highest, value ?? 0);
	const step = values.length > 1 ? 100 / (values.length - 1) : 0;
	let line = "";
	let area = "";
	let start: number | undefined;
	for (let i = 0; i <= values.length; i++) {
		const value = values[i];
		if (value === null || value === undefined) {
			if (start !== undefined) area += `L${((i - 1) * step).toFixed(2)},${HEIGHT}L${(start * step).toFixed(2)},${HEIGHT}Z`;
			start = undefined;
			continue;
		}
		const point = `${(i * step).toFixed(2)},${(highest > 0 ? HEIGHT - 2 - (value / highest) * (HEIGHT - 4) : HEIGHT - 2).toFixed(2)}`;
		line += `${start === undefined ? "M" : "L"}${point}`;
		area += `${start === undefined ? "M" : "L"}${point}`;
		start ??= i;
	}
	return (
		<svg className="sparkline" data-size={size} viewBox={`0 0 100 ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
			<path d={area} style={{ fill: color }} opacity="0.16" />
			<path d={line} style={{ stroke: color }} fill="none" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
		</svg>
	);
}
