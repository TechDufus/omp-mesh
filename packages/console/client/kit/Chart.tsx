// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: stacked bars per day, as amounts or as shares. The picture is hidden from screen readers;
// whoever cannot see or hover it opens the same numbers as a table.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { percent } from "./Share";

export interface Series {
	key: string;
	label: string;
	color: string;
	/** `null` is a day without the number, which is not the same as zero. */
	values: readonly (number | null)[];
}

export interface ChartProps {
	/** Axis label of each position, short. */
	ticks: readonly string[];
	/** What the tooltip and the table call each position, in full. */
	titles: readonly string[];
	/** Drawn from the bottom up. */
	series: readonly Series[];
	/** Names the measure, such as "Estimated cost". */
	label: string;
	format: (value: number) => string;
	formatAxis: (value: number) => string;
	/** How a day without a number reads. */
	missing: string;
	/** Each day as parts of its whole instead of amounts. */
	share?: boolean;
}

const HEIGHT = 230;
const PAD_TOP = 8;
const PAD_BOTTOM = 22;
const TICK_SPACING = 64;
const Y_TICKS = 4;
const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];

export function Chart({ ticks, titles, series, label, format, formatAxis, missing, share }: ChartProps) {
	const box = useRef<HTMLDivElement>(null);
	const plotRect = useRef<{ left: number; width: number } | null>(null);
	const [width, setWidth] = useState(0);
	const [hover, setHover] = useState<number>();
	const [table, setTable] = useState(false);
	const [off, setOff] = useState<ReadonlySet<string>>(() => new Set());
	const seriesSignature = series.map(each => each.key).join("\0");

	useEffect(() => {
		setOff(prev => (prev.size === 0 ? prev : new Set()));
		setHover(undefined);
	}, [seriesSignature]);

	useLayoutEffect(() => {
		const element = box.current;
		if (!element) return;
		setWidth(element.clientWidth);
		const observer = new ResizeObserver(entries => {
			plotRect.current = null;
			setWidth(Math.round(entries[0]?.contentRect.width ?? 0));
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const computed = useMemo(() => {
		const shown = series.filter(each => !off.has(each.key));
		const slots = ticks.length;
		// What each day adds up to, over every series: what a share is a share of.
		const wholes = ticks.map((_, i) => {
			let sum: number | null = null;
			for (const each of series) {
				const value = each.values[i];
				if (value !== null && value !== undefined) sum = (sum ?? 0) + value;
			}
			return sum;
		});
		const drawn = shown.map(each => ({
			...each,
			values: each.values.map((value, i) => {
				if (value === null || !share) return value;
				const whole = wholes[i] ?? 0;
				return whole > 0 ? value / whole : null;
			}),
		}));
		const stacks = ticks.map((_, i) => {
			let sum: number | null = null;
			for (const each of drawn) {
				const value = each.values[i];
				if (value !== null && value !== undefined) sum = (sum ?? 0) + value;
			}
			return sum;
		});
		const scale = share ? { max: 1, ticks: SHARE_TICKS } : niceScale(Math.max(0, ...stacks.map(sum => sum ?? 0)));
		const amountOf = share ? (value: number) => percent(value, 1) : format;
		const axis = scale.ticks.map(share ? amountOf : formatAxis);
		const padLeft = Math.max(26, Math.max(...axis.map(text => text.length)) * 6.6 + 10);
		const none = wholes.every(value => value === null);
		const total = share ? 0 : wholes.reduce<number>((sum, value) => sum + (value ?? 0), 0);
		const seriesTotals = new Map(series.map(each => [each.key, each.values.reduce<number>((sum, value) => sum + (value ?? 0), 0)]));
		return { shown, slots, wholes, drawn, stacks, scale, amountOf, axis, padLeft, none, total, seriesTotals };
	}, [ticks, series, off, share, format, formatAxis]);

	const { shown, slots, wholes, drawn, stacks, scale, amountOf, axis, padLeft, none, total, seriesTotals } = computed;
	const plotWidth = Math.max(0, width - padLeft - 4);
	const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
	const slot = slots > 0 ? plotWidth / slots : 0;
	const bar = Math.max(1, Math.min(40, slot * 0.72));
	const every = Math.max(1, Math.ceil(slots / Math.max(1, Math.floor(plotWidth / TICK_SPACING))));
	const x = (i: number) => padLeft + (i + 0.5) * slot;
	const y = (value: number) => PAD_TOP + plotHeight - (value / scale.max) * plotHeight;

	const read = (value: number | null | undefined) => (value === null || value === undefined ? missing : amountOf(value));
	const many = series.length > 1;
	const name = `${label} per day`;

	return (
		<figure className="chart-figure" aria-label={name}>
			<div className="chart" ref={box} style={{ height: HEIGHT }} aria-hidden="true" data-hovering={hover !== undefined}>
				{width > 0 && (
					<svg width={width} height={HEIGHT}>
						{scale.ticks.map((tick, i) => (
							<g key={tick}>
								<line className={i === 0 ? "chart-baseline" : "chart-grid"} x1={padLeft} x2={padLeft + plotWidth} y1={y(tick)} y2={y(tick)} />
								<text className="chart-axis" x={padLeft - 8} y={y(tick)} dy="0.32em" textAnchor="end">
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
						{ticks.map((_, i) => {
							let base = 0;
							return (
								<g key={titles[i]}>
									{drawn.map(each => {
										const value = each.values[i];
										if (!value) return null;
										const bottom = y(base);
										base += value;
										const height = Math.max(1, bottom - y(base));
										// A hairline of the card between the parts of a stack.
										return (
											<rect
												key={each.key}
												className="chart-bar"
												data-hover={hover === i}
												x={x(i) - bar / 2}
												y={bottom - height}
												width={bar}
												height={base === value || height < 3 ? height : height - 1}
												style={{ fill: each.color }}
											/>
										);
									})}
								</g>
							);
						})}
						<rect
							x={padLeft}
							y={PAD_TOP}
							width={plotWidth}
							height={plotHeight}
							fill="transparent"
							onPointerEnter={event => {
								const bounds = event.currentTarget.getBoundingClientRect();
								plotRect.current = { left: bounds.left, width: bounds.width };
							}}
							onPointerMove={event => {
								const bounds = plotRect.current ?? event.currentTarget.getBoundingClientRect();
								plotRect.current = { left: bounds.left, width: bounds.width };
								const i = Math.floor((event.clientX - bounds.left) / (bounds.width / slots));
								setHover(prev => (i >= 0 && i < slots ? (prev === i ? prev : i) : undefined));
							}}
							onPointerLeave={() => {
								plotRect.current = null;
								setHover(undefined);
							}}
						/>
					</svg>
				)}
				{none && <div className="chart-empty">{missing} in this period</div>}
				{hover !== undefined && (
					<div className="chart-tooltip" style={x(hover) > width / 2 ? { right: width - x(hover) + 12 } : { left: x(hover) + 12 }}>
						<span className="chart-tooltip-title">{titles[hover]}</span>
						{wholes[hover] === null ? (
							<span>{missing}</span>
						) : (
							drawn.toReversed().map(each => {
								const value = each.values[hover];
								if (many && !value) return null;
								return (
									<span key={each.key} className="chart-tooltip-row">
										<span className="swatch" style={{ background: each.color }} />
										<span>{each.label}</span>
										<strong>{read(value)}</strong>
									</span>
								);
							})
						)}
						{many && !share && wholes[hover] !== null && (
							<span className="chart-tooltip-row chart-tooltip-total">
								<span className="swatch" />
								<span>Total</span>
								<strong>{read(stacks[hover])}</strong>
							</span>
						)}
					</div>
				)}
			</div>
			<div className="chart-foot">
				{many ? (
					<ul className="legend" aria-label={`Series of ${label.toLowerCase()}; press one to leave it out`}>
						{series.map(each => (
							<li key={each.key}>
								<button
									type="button"
									aria-pressed={!off.has(each.key)}
									onClick={() => {
										const next = new Set(off);
										if (!next.delete(each.key)) next.add(each.key);
										setOff(next);
									}}
								>
									<span className="swatch" style={{ background: each.color }} aria-hidden="true" />
									{each.label}
									{!share && (
										<span className="legend-value">
											{percent(seriesTotals.get(each.key) ?? 0, total)}
										</span>
									)}
								</button>
							</li>
						))}
					</ul>
				) : (
					<span />
				)}
				<button type="button" className="btn btn-small btn-ghost" aria-expanded={table} onClick={() => setTable(!table)}>
					{table ? "Hide the table" : "Show as a table"}
					<span className="sr-only"> of {name.toLowerCase()}</span>
				</button>
			</div>
			{table && (
				// A long period scrolls, and the keyboard has to reach what scrolls.
				<div className="chart-table" role="region" aria-label={`${name}, as a table`} tabIndex={0}>
					<table className="table table-figures" aria-label={name}>
						<thead>
							<tr>
								<th scope="col">Day</th>
								{many ? (
									shown.map(each => (
										<th key={each.key} scope="col" data-end>
											{each.label}
										</th>
									))
								) : (
									<th scope="col" data-end>
										{label}
									</th>
								)}
								{many && !share && (
									<th scope="col" data-end>
										Total
									</th>
								)}
							</tr>
						</thead>
						<tbody>
							{titles.map((title, i) => (
								<tr key={title}>
									<td>{title}</td>
									{drawn.map(each => (
										<td key={each.key} data-end data-label={many ? each.label : label}>
											{read(each.values[i])}
										</td>
									))}
									{many && !share && (
										<td data-end data-label="Total">
											{read(stacks[i])}
										</td>
									)}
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
