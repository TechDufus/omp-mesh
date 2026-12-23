// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: one measure at a time, as bars per day. The picture is hidden from screen readers; whoever
// cannot see or hover it opens the same numbers as a table.
import { useLayoutEffect, useRef, useState } from "react";

export interface ChartProps {
	/** Axis label of each position, short. */
	ticks: readonly string[];
	/** What the tooltip and the table call each position, in full. */
	titles: readonly string[];
	/** `null` is a day without the number, which is not the same as zero. */
	values: readonly (number | null)[];
	/** Names the measure, such as "Estimated cost". */
	label: string;
	format: (value: number) => string;
	formatAxis: (value: number) => string;
	/** How a missing value reads. */
	missing: string;
}

const HEIGHT = 200;
const PAD_TOP = 8;
const PAD_BOTTOM = 22;
const TICK_SPACING = 64;
const Y_TICKS = 4;

export function Chart({ ticks, titles, values, label, format, formatAxis, missing }: ChartProps) {
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [hover, setHover] = useState<number>();
	const [table, setTable] = useState(false);

	useLayoutEffect(() => {
		const element = box.current;
		if (!element) return;
		setWidth(element.clientWidth);
		const observer = new ResizeObserver(entries => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const slots = values.length;
	let highest = 0;
	for (const value of values) highest = Math.max(highest, value ?? 0);
	const scale = niceScale(highest);
	const axis = scale.ticks.map(formatAxis);
	const padLeft = Math.max(26, Math.max(...axis.map(text => text.length)) * 6.4 + 10);
	const plotWidth = Math.max(0, width - padLeft - 4);
	const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
	const slot = slots > 0 ? plotWidth / slots : 0;
	const bar = Math.max(1, Math.min(40, slot * 0.7));
	const every = Math.max(1, Math.ceil(slots / Math.max(1, Math.floor(plotWidth / TICK_SPACING))));
	const x = (i: number) => padLeft + (i + 0.5) * slot;
	const y = (value: number) => PAD_TOP + plotHeight - (value / scale.max) * plotHeight;

	const read = (value: number | null) => (value === null ? missing : format(value));
	const none = values.every(value => value === null);

	return (
		<figure className="chart-figure">
			<div className="chart-head">
				<figcaption>{label} per day</figcaption>
				<button type="button" className="btn btn-small btn-ghost" aria-expanded={table} onClick={() => setTable(!table)}>
					{table ? "Hide the table" : "Show as a table"}
					<span className="sr-only"> of {label.toLowerCase()} per day</span>
				</button>
			</div>
			<div className="chart" ref={box} style={{ height: HEIGHT }} aria-hidden="true">
				{width > 0 && (
					<svg width={width} height={HEIGHT}>
						{scale.ticks.map((tick, i) => (
							<g key={tick}>
								<line className={i === 0 ? "chart-baseline" : "chart-grid"} x1={padLeft} x2={padLeft + plotWidth} y1={y(tick)} y2={y(tick)} />
								<text className="chart-axis" x={padLeft - 7} y={y(tick)} dy="0.32em" textAnchor="end">
									{axis[i]}
								</text>
							</g>
						))}
						{ticks.map((tick, i) =>
							(slots - 1 - i) % every === 0 ? (
								<text key={titles[i]} className="chart-axis" x={x(i)} y={HEIGHT - 6} textAnchor={i === slots - 1 && slot < 30 ? "end" : "middle"}>
									{tick}
								</text>
							) : null,
						)}
						{hover !== undefined && <rect className="chart-cursor" x={padLeft + hover * slot} y={PAD_TOP} width={slot} height={plotHeight} />}
						{values.map((value, i) =>
							value ? <rect key={titles[i]} className="chart-bar" x={x(i) - bar / 2} y={y(value)} width={bar} height={Math.max(1, y(0) - y(value))} /> : null,
						)}
						<rect
							x={padLeft}
							y={PAD_TOP}
							width={plotWidth}
							height={plotHeight}
							fill="transparent"
							onPointerMove={event => {
								const bounds = event.currentTarget.getBoundingClientRect();
								const i = Math.floor((event.clientX - bounds.left) / (bounds.width / slots));
								setHover(i >= 0 && i < slots ? i : undefined);
							}}
							onPointerLeave={() => setHover(undefined)}
						/>
					</svg>
				)}
				{none && <div className="chart-empty">{missing} in this period</div>}
				{hover !== undefined && (
					<div className="chart-tooltip" style={x(hover) > width / 2 ? { right: width - x(hover) + 10 } : { left: x(hover) + 10 }}>
						<strong>{titles[hover]}</strong>
						<span>{read(values[hover] ?? null)}</span>
					</div>
				)}
			</div>
			{table && (
				// A long period scrolls, and the keyboard has to reach what scrolls.
				<div className="chart-table" role="region" aria-label={`${label} per day, as a table`} tabIndex={0}>
					<table className="table" aria-label={`${label} per day`}>
						<thead>
							<tr>
								<th scope="col">Day</th>
								<th scope="col" data-end>
									{label}
								</th>
							</tr>
						</thead>
						<tbody>
							{values.map((value, i) => (
								<tr key={titles[i]}>
									<td>{titles[i]}</td>
									<td data-end data-label={label}>
										{read(value)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</figure>
	);
}

/** An axis maximum rounded up to 1, 2, 2.5 or 5 times a power of ten, and evenly spaced ticks from 0. */
function niceScale(highest: number): { max: number; ticks: number[] } {
	if (!(highest > 0)) return { max: 1, ticks: [0] };
	const rough = highest / Y_TICKS;
	const magnitude = 10 ** Math.floor(Math.log10(rough));
	const step = [1, 2, 2.5, 5, 10].map(factor => factor * magnitude).find(each => each >= rough) ?? 10 * magnitude;
	const max = Math.ceil(highest / step) * step;
	const ticks: number[] = [];
	for (let tick = 0; tick <= max + step / 2; tick += step) ticks.push(Number(tick.toPrecision(12)));
	return { max, ticks };
}
