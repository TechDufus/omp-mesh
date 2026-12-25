/** Three machines and the lines between them: the mark of the console. `id` keeps the gradient unique on a page. */
export function MeshMark({ id, size }: { id: string; size: number }) {
	const paint = `url(#mesh-${id})`;
	return (
		<svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
			<defs>
				<linearGradient id={`mesh-${id}`} gradientUnits="userSpaceOnUse" x1="2" y1="2" x2="22" y2="22">
					<stop offset="0" stopColor="#f84fcc" />
					<stop offset=".5" stopColor="#9362f4" />
					<stop offset="1" stopColor="#00dbe4" />
				</linearGradient>
			</defs>
			<path d="M6 6.5 18 9M6 6.5 10 18M18 9l-8 9" stroke={paint} strokeWidth="2" fill="none" />
			<circle cx="6" cy="6.5" r="3.5" fill={paint} />
			<circle cx="18" cy="9" r="3.5" fill={paint} />
			<circle cx="10" cy="18" r="3.5" fill={paint} />
		</svg>
	);
}

export function GitHubMark({ size }: { size: number }) {
	return (
		<svg viewBox="0 0 16 16" width={size} height={size} fill="currentColor" aria-hidden="true">
			<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
		</svg>
	);
}
