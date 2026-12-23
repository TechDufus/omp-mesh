// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: state is a mark of its own shape plus a word, and every empty or failed view says what to do next.
import { Ban, Check, CircleAlert, CircleDashed, Clock, Info, type LucideIcon, Pause, RotateCw, TriangleAlert, Wifi, WifiOff } from "lucide-react";
import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "bad" | "off";

const MARKS = {
	on: Wifi,
	off: WifiOff,
	ok: Check,
	wait: Clock,
	paused: Pause,
	stopped: Ban,
	alert: CircleAlert,
	none: CircleDashed,
} satisfies Record<string, LucideIcon>;

export function Status({ tone, mark, children }: { tone: Tone; mark: keyof typeof MARKS; children: ReactNode }) {
	const Icon = MARKS[mark];
	return (
		<span className={`badge badge-${tone}`}>
			<Icon size={12} aria-hidden />
			{children}
		</span>
	);
}

export function Banner({ tone, children, action }: { tone: "warn" | "bad" | "note"; children: ReactNode; action?: ReactNode }) {
	return (
		<div className={tone === "note" ? "banner" : `banner banner-${tone}`}>
			{tone === "note" ? <Info size={15} aria-hidden /> : <TriangleAlert size={15} aria-hidden />}
			<div className="banner-text">{children}</div>
			{action}
		</div>
	);
}

export function Loading({ rows = 4 }: { rows?: number }) {
	return (
		<div className="skeleton" role="status">
			<span className="sr-only">Loading</span>
			{Array.from({ length: rows }, (_, index) => (
				<span key={index} aria-hidden />
			))}
		</div>
	);
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
	return (
		<div className="empty">
			<strong>{title}</strong>
			{children && <p>{children}</p>}
			{action && <div className="actions">{action}</div>}
		</div>
	);
}

export function Failed({ message, retry }: { message: string; retry?: () => void }) {
	return (
		<div role="alert">
			<Banner
				tone="bad"
				action={
					retry && (
						<button type="button" className="btn btn-small" onClick={retry}>
							<RotateCw size={13} aria-hidden /> Try again
						</button>
					)
				}
			>
				{message}
			</Banner>
		</div>
	);
}
