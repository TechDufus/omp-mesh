import { useId } from "react";

/** Three machines and the lines between them, painted with omp's gradient. */
export function Mark() {
	const gradient = useId();
	const paint = `url(#${gradient})`;
	return (
		<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
			<defs>
				<linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="2" y1="2" x2="22" y2="22">
					<stop offset="0" stopColor="oklch(0.7 0.24 340)" />
					<stop offset=".5" stopColor="oklch(0.62 0.21 295)" />
					<stop offset="1" stopColor="oklch(0.81 0.14 200)" />
				</linearGradient>
			</defs>
			<path d="M6 6.5 18 9M6 6.5 10 18M18 9l-8 9" stroke={paint} strokeWidth="2" fill="none" />
			<circle cx="6" cy="6.5" r="3.5" fill={paint} />
			<circle cx="18" cy="9" r="3.5" fill={paint} />
			<circle cx="10" cy="18" r="3.5" fill={paint} />
		</svg>
	);
}
