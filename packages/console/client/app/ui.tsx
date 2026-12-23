// The pieces every page is made of: heading, section, dialogs that ask before they act, and fields.
import type { Check as Checker, Reason } from "@omp-mesh/api";
import { ChevronLeft, Copy, User, Users } from "lucide-react";
import { type ReactNode, type SubmitEvent, useEffect, useId, useRef, useState } from "react";
import { Boundary } from "../kit/Boundary";
import { Dialog } from "../kit/Dialog";
import { Sparkline } from "../kit/Sparkline";
import { Failed, Loading } from "../kit/states";
import { day } from "./format";
import type { Loaded } from "./query";
import { changed, explain, notify, useStore } from "./store";

export function PageHead({ title, about, back, actions, children }: { title: string; about?: ReactNode; back?: { href: string; label: string }; actions?: ReactNode; children?: ReactNode }) {
	useEffect(() => {
		document.title = `${title} · omp-mesh`;
	}, [title]);
	return (
		<header className="page-header">
			<div>
				{back && (
					<a className="crumb" href={back.href}>
						<ChevronLeft size={14} aria-hidden />
						{back.label}
					</a>
				)}
				<h1 tabIndex={-1}>{title}</h1>
				{about && <p className="page-description">{about}</p>}
				{children && <div className="head-marks">{children}</div>}
			</div>
			{actions && <div className="actions">{actions}</div>}
		</header>
	);
}

/** A card with a title, what it shows in a line, and its actions at the top right. */
export function Section({ title, count, actions, note, children }: { title: string; count?: number; actions?: ReactNode; note?: ReactNode; children: ReactNode }) {
	const id = useId();
	return (
		<section className="card" aria-labelledby={id}>
			<header className="card-header">
				<div className="card-titles">
					<h2 className="card-title" id={id}>
						{title}
						{count !== undefined && <span>{count}</span>}
					</h2>
					{note && <p className="card-description">{note}</p>}
				</div>
				{actions && <div className="card-actions">{actions}</div>}
			</header>
			<div className="card-body">
				<Boundary>{children}</Boundary>
			</div>
		</section>
	);
}

/** Draws inside the boundary, where an error of `draw` is caught. */
function Shown<T>({ data, draw }: { data: T; draw: (data: T) => ReactNode }) {
	return draw(data);
}

/** Shows a read once there is something to show, and why not until then. */
export function Read<T>({ from, children, rows }: { from: Loaded<T>; children: (data: T) => ReactNode; rows?: number }) {
	// While the relay is away the page says so once, at its top; what was read before stays.
	const offline = useStore("offline");
	return (
		<>
			{from.error && !(offline && from.data !== undefined) && <Failed message={from.error} retry={from.reload} />}
			{from.data === undefined ? (
				!from.error && <Loading rows={rows} />
			) : (
				<Boundary of={from.data}>
					<Shown data={from.data} draw={children} />
				</Boundary>
			)}
		</>
	);
}

/** Who added something and when, as far as the relay knows. */
export function addedText(by?: string, at?: number): string {
	return [by && `by ${by}`, at !== undefined && `on ${day(at)}`].filter(Boolean).join(" ");
}

/** Why somebody has a project: every reason. Who added them and when only when `history` asks for it. */
export function Reasons({ reasons, history }: { reasons: readonly Reason[]; history?: boolean }) {
	return (
		<ul className="reasons">
			{reasons.map(reason => {
				const Icon = reason.via === "direct" ? User : Users;
				const added = history ? addedText(reason.by, reason.at) : "";
				return (
					<li key={reason.team?.id ?? "direct"} className="badge">
						<Icon size={12} aria-hidden />
						{reason.via === "direct" ? "Added directly" : reason.team ? <a href={`#/teams/${reason.team.id}`}>Team {reason.team.name}</a> : "A team"}
						{added && <span>{added}</span>}
					</li>
				);
			})}
		</ul>
	);
}

export interface Figure {
	label: string;
	value: ReactNode;
	/** Small print under the value: what changed, what the number is. */
	hint?: ReactNode;
	/** The number day by day, drawn under it. */
	trend?: { values: readonly (number | null)[]; color?: string };
	/** The value is a name of code, such as a model. */
	mono?: boolean;
}

/** Figures sharing one card, separated by hairlines. */
export function Figures({ items, small }: { items: readonly Figure[]; small?: boolean }) {
	return (
		<dl className="stat-grid" data-size={small ? "sm" : undefined}>
			{items.map(item => (
				<div className="stat" key={item.label}>
					<dt>{item.label}</dt>
					<dd className={item.mono ? "stat-value mono" : "stat-value"}>{item.value}</dd>
					{item.hint && <dd className="stat-foot">{item.hint}</dd>}
					{item.trend && item.trend.values.length > 1 && (
						<dd className="stat-spark">
							<Sparkline values={item.trend.values} color={item.trend.color} />
						</dd>
					)}
				</div>
			))}
		</dl>
	);
}

/** What is wrong with a name, by the same rule the relay applies. Nothing for an empty field. */
export function nameProblem(check: Checker<string>, value: string): string | undefined {
	if (!value) return;
	try {
		check(value);
	} catch {
		return "Use up to 24 small letters, digits and hyphens, starting and ending with a letter or digit. Some words are reserved, such as anyone and all.";
	}
}

interface FormDialogProps {
	title: string;
	submit: string;
	danger?: boolean;
	/** Not until this is true, as while what would happen is still being worked out. */
	ready?: boolean;
	onClose: () => void;
	/** Returns what to say was done. The dialog closes unless it returns `null`. */
	onSubmit: () => Promise<string | null>;
	children: ReactNode;
}

/** A dialog that changes something: it says why it could not, and stays open until it could. */
export function FormDialog({ title, submit, danger, ready = true, onClose, onSubmit, children }: FormDialogProps) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	const send = (event: SubmitEvent) => {
		event.preventDefault();
		if (busy || !ready) return;
		setBusy(true);
		setError(undefined);
		onSubmit().then(
			done => {
				changed();
				// The dialog stays for a further step.
				if (done === null) return alive.current ? setBusy(false) : undefined;
				if (done) notify(done);
				if (alive.current) onClose();
			},
			(cause: unknown) => {
				// A change that failed because another came first must be shown what there is now.
				changed();
				if (!alive.current) return;
				setBusy(false);
				setError(explain(cause));
			},
		);
	};

	return (
		<Dialog title={title} onClose={onClose}>
			<form onSubmit={send} noValidate>
				<div className="dialog-body">
					{children}
					{error && <Failed message={error} />}
				</div>
				<div className="dialog-foot">
					<button type="button" className="btn" onClick={onClose} data-autofocus={danger || undefined}>
						Cancel
					</button>
					<button type="submit" className={danger ? "btn btn-danger-fill" : "btn btn-primary"} disabled={busy || !ready}>
						{busy ? "Working…" : submit}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

interface ConfirmProps {
	title: string;
	confirm: string;
	/** In plain words what will happen; worked out from what the relay says now. */
	effects: () => Promise<readonly string[]>;
	onClose: () => void;
	onConfirm: () => Promise<string | null>;
	children?: ReactNode;
}

/** Asks before what cannot be undone by the same button. Nothing can be confirmed before its effects are on screen. */
export function Confirm({ title, confirm, effects, onClose, onConfirm, children }: ConfirmProps) {
	const [lines, setLines] = useState<readonly string[]>();
	const [error, setError] = useState<string>();
	const work = useRef(effects);
	useEffect(() => {
		work.current().then(setLines, (cause: unknown) => setError(explain(cause)));
	}, []);
	return (
		<FormDialog title={title} submit={confirm} danger ready={lines !== undefined} onClose={onClose} onSubmit={onConfirm}>
			{error && <Failed message={`Could not work out what this would change. ${error}`} />}
			{!lines && !error && <Loading rows={2} />}
			{lines && (
				<ul className="effects">
					{lines.map(line => (
						<li key={line}>{line}</li>
					))}
				</ul>
			)}
			{children}
		</FormDialog>
	);
}

interface FieldProps {
	label: string;
	hint?: ReactNode;
	value: string;
	onChange: (value: string) => void;
	type?: "text" | "number" | "date" | "search" | "password";
	autoFocus?: boolean;
	invalid?: string;
	lines?: number;
	placeholder?: string;
	wide?: boolean;
	/** The label beside the field, as among a card's actions. */
	inline?: boolean;
}

export function Field({ label, hint, value, onChange, type = "text", autoFocus, invalid, lines, placeholder, wide, inline }: FieldProps) {
	const id = useId();
	const shared = {
		id,
		className: "input",
		value,
		placeholder,
		autoComplete: "off",
		spellCheck: false,
		autoCapitalize: "none",
		"aria-invalid": invalid ? true : undefined,
		"aria-describedby": hint || invalid ? `${id}-hint` : undefined,
		"data-autofocus": autoFocus || undefined,
		onChange: (event: { target: { value: string } }) => onChange(event.target.value),
	};
	return (
		<div className={inline ? "field field-inline" : wide ? "field field-wide" : "field"}>
			<label htmlFor={id}>{label}</label>
			{lines ? <textarea {...shared} rows={lines} /> : <input {...shared} type={type} />}
			{(invalid || hint) && (
				<span id={`${id}-hint`} className={invalid ? "field-hint tone-bad" : "field-hint"}>
					{invalid || hint}
				</span>
			)}
		</div>
	);
}

export function Select({ label, value, onChange, options, autoFocus, hint }: { label: string; value: string; onChange: (value: string) => void; options: readonly { value: string; label: string }[]; autoFocus?: boolean; hint?: ReactNode }) {
	const id = useId();
	return (
		<div className="field">
			<label htmlFor={id}>{label}</label>
			<select id={id} className="input" value={value} onChange={event => onChange(event.target.value)} data-autofocus={autoFocus || undefined}>
				{options.map(option => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</select>
			{hint && <span className="field-hint">{hint}</span>}
		</div>
	);
}

export function Check({ label, hint, checked, onChange, disabled }: { label: string; hint?: ReactNode; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
	return (
		<label className="check">
			<input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
			<span>
				{label}
				{hint && <span>{hint}</span>}
			</span>
		</label>
	);
}

/** Something shown only here and only now, with a button that copies it. */
export function Secret({ value, label }: { value: string; label: string }) {
	const [copied, setCopied] = useState<"yes" | "no">();
	return (
		<div className="field">
			<span className="field-label">{label}</span>
			<div className="secret">
				<code>{value}</code>
				<button
					type="button"
					className="btn"
					data-autofocus
					onClick={() =>
						navigator.clipboard.writeText(value).then(
							() => setCopied("yes"),
							() => setCopied("no"),
						)
					}
				>
					<Copy size={14} aria-hidden /> Copy
				</button>
			</div>
			<span className="field-hint" role="status">
				{copied === "yes" ? "Copied." : copied === "no" ? "The browser did not let the page copy it: select the text and copy it yourself." : ""}
			</span>
		</div>
	);
}
