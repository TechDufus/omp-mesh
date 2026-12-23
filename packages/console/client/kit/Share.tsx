// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: every share is also written out, so the bars are only for the eye.
import type { ReactNode } from "react";

export interface Segment {
	key: string;
	label: string;
	value: number;
	color: string;
}

/** `42%`, or `<1%` for a part that would round to nothing. */
export function percent(part: number, whole: number): string {
	if (whole <= 0 || part <= 0) return "0%";
	const share = (part / whole) * 100;
	return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** One bar split in proportion, with a legend that names each part and its share. */
export function Shares({ segments }: { segments: readonly Segment[] }) {
	const total = segments.reduce((sum, segment) => sum + segment.value, 0);
	return (
		<>
			<div className="share-bar" aria-hidden="true">
				{segments.map(segment => segment.value > 0 && <span key={segment.key} style={{ flexGrow: segment.value / total, background: segment.color }} />)}
			</div>
			<ul className="legend">
				{segments.map(segment => (
					<li key={segment.key}>
						<span className="swatch" style={{ background: segment.color }} aria-hidden="true" />
						{segment.label}
						<span className="legend-value">{percent(segment.value, total)}</span>
					</li>
				))}
			</ul>
		</>
	);
}

export interface Ranked {
	key: string;
	label: ReactNode;
	value: number;
	display: string;
}

/** Rows from the largest down, each with a fill as long as its part of the largest. */
export function BarList({ items, color, label }: { items: readonly Ranked[]; color: string; label: string }) {
	const highest = Math.max(0, ...items.map(item => item.value));
	return (
		<ol className="bar-list" aria-label={label}>
			{items.map(item => (
				<li key={item.key}>
					<span className="bar-list-fill" style={{ width: `${highest > 0 ? (item.value / highest) * 100 : 0}%`, background: color }} aria-hidden="true" />
					<span className="bar-list-label">{item.label}</span>
					<span className="bar-list-value">{item.display}</span>
				</li>
			))}
		</ol>
	);
}
