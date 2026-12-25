// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see LICENSE.
// Changed for omp-mesh: a native modal <dialog>, which keeps focus inside and the page behind it inert.
import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";

export interface DialogProps {
	title: ReactNode;
	/** Esc, the close button and a click beside the dialog. Without it there is no such button, and only what the dialog itself offers closes it. */
	onClose?: () => void;
	children: ReactNode;
	className?: string;
}

/** Mounted while open. Focus goes to `[data-autofocus]` and returns to whatever opened it. */
export function Dialog({ title, onClose, children, className }: DialogProps) {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();

	useEffect(() => {
		const dialog = ref.current;
		if (!dialog) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		dialog.showModal();
		dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
		return () => {
			dialog.close();
			// The opener may be gone: the thing it belonged to was removed.
			if (opener?.isConnected) opener.focus();
			else document.querySelector<HTMLElement>("main")?.focus();
		};
	}, []);

	return (
		<dialog
			ref={ref}
			className={className}
			aria-labelledby={titleId}
			onCancel={event => {
				event.preventDefault();
				onClose?.();
			}}
			onMouseDown={event => {
				if (event.target === event.currentTarget) onClose?.();
			}}
		>
			<div className="dialog-box">
				<header className="dialog-head">
					<h2 id={titleId}>{title}</h2>
					{onClose && (
						<button type="button" className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
							<X size={16} aria-hidden />
						</button>
					)}
				</header>
				{children}
			</div>
		</dialog>
	);
}
