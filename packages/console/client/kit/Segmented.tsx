// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: a radio group that works with the arrow keys and has one tab stop.
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";

export interface SegmentedOption<T extends string> {
	value: T;
	label: string;
	title?: string;
}

export function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: readonly SegmentedOption<T>[]; value: T; onChange: (value: T) => void }) {
	const root = useRef<HTMLDivElement>(null);
	const [thumb, setThumb] = useState<{ left: number; width: number }>();

	useLayoutEffect(() => {
		const element = root.current;
		if (!element) return;
		const measure = () => {
			const checked = element.querySelector<HTMLElement>('[aria-checked="true"]');
			if (checked) setThumb({ left: checked.offsetLeft, width: checked.offsetWidth });
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [value]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const at = options.findIndex(option => option.value === value);
		const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
		const to = step ? (at + step + options.length) % options.length : event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : -1;
		if (to < 0) return;
		event.preventDefault();
		onChange(options[to].value);
		event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
	};

	return (
		<div ref={root} className="segmented" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
			{thumb && <span className="segmented-thumb" style={thumb} aria-hidden="true" />}
			{options.map(option => (
				<button key={option.value} type="button" role="radio" title={option.title} aria-checked={option.value === value} tabIndex={option.value === value ? 0 : -1} onClick={() => onChange(option.value)}>
					{option.label}
				</button>
			))}
		</div>
	);
}
