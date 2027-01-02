// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: headers sort by button, no click-only rows (the first cell holds a link), rows stack on narrow screens.
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface Column<T> {
	key: string;
	header: string;
	cell: (row: T) => ReactNode;
	/** Makes the column sortable. */
	sort?: (row: T) => number | string;
	/** Numbers and times line up on the right. */
	end?: boolean;
	/** Keeps the header for screen readers only, as for a column of buttons. */
	quiet?: boolean;
}

export interface TableProps<T> {
	/** Read aloud as the table's name. */
	label: string;
	columns: readonly Column<T>[];
	rows: readonly T[];
	rowKey: (row: T) => string;
	/** Without it the rows keep the order they came in. */
	initialSort?: string;
	/** The first order is largest first. */
	initialDown?: boolean;
	/** Rows of figures, which on a narrow screen sit two beside each other and not one under another. */
	figures?: boolean;
}

export function Table<T>({ label, columns, rows, rowKey, initialSort, initialDown = false, figures }: TableProps<T>) {
	const [sort, setSort] = useState<{ key: string; down: boolean } | null>(initialSort ? { key: initialSort, down: initialDown } : null);
	const sortColumn = sort ? columns.find(column => column.key === sort.key) : undefined;
	const by = sortColumn?.sort;
	const sortDown = sort?.down ?? false;
	const sorted = useMemo(() => {
		if (!by) return rows;
		return rows.toSorted((a, b) => {
			const left = by(a);
			const right = by(b);
			const order = typeof left === "number" && typeof right === "number" ? left - right : COLLATOR.compare(String(left), String(right));
			return sortDown ? -order : order;
		});
	}, [rows, by, sortDown]);

	return (
		<div className="table-wrap">
			<table className={figures ? "table table-figures" : "table"} role="table" aria-label={label}>
				<thead role="rowgroup">
					<tr role="row">
						{columns.map(column => {
							const active = sort?.key === column.key;
							return (
								<th key={column.key} role="columnheader" scope="col" data-end={column.end || undefined} aria-sort={active ? (sort.down ? "descending" : "ascending") : undefined}>
									{column.quiet ? (
										<span className="sr-only">{column.header}</span>
									) : column.sort ? (
										<button
											type="button"
											onClick={() =>
												setSort(prev =>
													prev?.key === column.key ? { key: column.key, down: !prev.down } : { key: column.key, down: column.end === true },
												)
											}
										>
											{column.header}
											{active ? (
												sort.down ? (
													<ArrowDown size={11} aria-hidden />
												) : (
													<ArrowUp size={11} aria-hidden />
												)
											) : (
												<ArrowUpDown size={10} className="sort-idle" aria-hidden />
											)}
										</button>
									) : (
										column.header
									)}
								</th>
							);
						})}
					</tr>
				</thead>
				<tbody role="rowgroup">
					{sorted.map(row => (
						<tr key={rowKey(row)} role="row">
							{columns.map((column, index) => (
								<td key={column.key} role="cell" data-label={index && !column.quiet ? column.header : undefined} data-end={column.end || undefined}>
									{column.cell(row)}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/** A number with a small bar as long as its part of the largest in the column; the number says it too. */
export function Metered({ value, share, color }: { value: string; share: number; color?: string }) {
	return (
		<span className="meter-cell">
			{value}
			<span className="meter" aria-hidden="true">
				<span style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%`, background: color }} />
			</span>
		</span>
	);
}
