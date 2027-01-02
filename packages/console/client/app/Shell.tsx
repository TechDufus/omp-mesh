// Adapted from omp-stats' and omp-cloud's shells (MIT; see ../kit/LICENSE): a fixed glass bar, a sidebar on the page's
// ground and one inset panel with the content; on narrow screens the sidebar is a drawer.
import type { Me } from "@omp-mesh/api";
import { ArrowRightLeft, ChartColumn, FolderGit2, HeartPulse, House, KeyRound, LayoutGrid, LogOut, type LucideIcon, Menu, Monitor, MonitorSmartphone, Moon, ScrollText, Search, Settings, Sun, TriangleAlert, User, Users, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "../kit/Dialog";
import { Segmented } from "../kit/Segmented";
import { Banner, Failed } from "../kit/states";
import { type ThemePreference, useThemePreference } from "../kit/theme";
import { ago } from "./format";
import { outcomeText } from "./github";
import { Mark } from "./Mark";
import { navigate, type PageId } from "./route";
import { useShortcuts, useShortcutsSetting } from "./shortcuts";
import { cameBack, changed, choosePeriod, type Days, dismissNotice, goWithout, PERIODS, signOut, useLiveStream, useReadAt, useStore } from "./store";

interface NavItem {
	page: PageId;
	label: string;
	icon: LucideIcon;
	/** The letter after `g` that jumps there. */
	key: string;
}

type Nav = readonly { label: string; items: readonly NavItem[] }[];

const MY_MESH: NavItem = { page: "me", label: "My mesh", icon: House, key: "y" };

const ADMIN_NAV: Nav = [
	{
		label: "Usage",
		items: [
			{ page: "overview", label: "Overview", icon: LayoutGrid, key: "o" },
			{ page: "metrics", label: "Metrics", icon: ChartColumn, key: "m" },
		],
	},
	{
		label: "Who and what",
		items: [
			{ page: "people", label: "People", icon: User, key: "p" },
			{ page: "teams", label: "Teams", icon: Users, key: "t" },
			{ page: "projects", label: "Projects", icon: FolderGit2, key: "j" },
			{ page: "machines", label: "Machines", icon: MonitorSmartphone, key: "c" },
		],
	},
	{
		label: "Records",
		items: [
			{ page: "deliveries", label: "Deliveries", icon: ArrowRightLeft, key: "d" },
			{ page: "audit", label: "Audit log", icon: ScrollText, key: "a" },
		],
	},
	{
		label: "Relay",
		items: [
			{ page: "keys", label: "Service keys", icon: KeyRound, key: "k" },
			{ page: "health", label: "Health", icon: HeartPulse, key: "h" },
			{ page: "settings", label: "Settings", icon: Settings, key: "s" },
		],
	},
	{ label: "You", items: [MY_MESH] },
];

const MEMBER_NAV: Nav = [{ label: "You", items: [MY_MESH] }];

const keysOf = (nav: Nav) => new Map(nav.flatMap(group => group.items.map(item => [item.key, item.page] as const)));
const ADMIN_KEYS = keysOf(ADMIN_NAV);
const MEMBER_KEYS = keysOf(MEMBER_NAV);

const ROLE_WORDS = { owner: "owner", admin: "admin", member: "member" } as const;

const PERIOD_OPTIONS = PERIODS.map((days, i) => ({ value: String(days), label: `${days} days`, title: `The last ${days} days (${i + 1})` }));

const THEMES: Record<ThemePreference, { label: string; icon: LucideIcon; next: ThemePreference }> = {
	system: { label: "System theme", icon: Monitor, next: "light" },
	light: { label: "Light theme", icon: Sun, next: "dark" },
	dark: { label: "Dark theme", icon: Moon, next: "system" },
};

function ThemeButton() {
	const [theme, setTheme] = useThemePreference();
	const { label, icon: Icon, next } = THEMES[theme];
	return (
		<button type="button" className="btn btn-ghost btn-icon" onClick={() => setTheme(next)} aria-label={`${label} (press to switch)`} title={`${label}; press to switch`}>
			<Icon size={15} aria-hidden />
		</button>
	);
}

/** Whether the relay answers, and how long ago it last did. Pressing it reads everything again. */
function LiveChip() {
	const offline = useStore("offline");
	const readAt = useReadAt();
	const streaming = useLiveStream();
	const [, tick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => {
			if (!document.hidden) tick(count => count + 1);
		}, 15_000);
		return () => clearInterval(timer);
	}, []);
	return (
		<button
			type="button"
			className="live-chip"
			onClick={changed}
			title={offline ? "Relay offline — click to retry" : streaming ? "Live updates connected — click to refresh now" : "Click to refresh now"}
		>
			{offline ? <TriangleAlert size={13} className="tone-warn" aria-hidden /> : <span className={streaming ? "dot dot-stream" : "dot"} aria-hidden="true" />}
			<span className="live-chip-word">{offline ? "Not answering" : "Live"}</span>
			{!offline && readAt !== undefined && <span className="live-chip-age">{ago(readAt)}</span>}
			<span className="sr-only">{offline ? "The relay is not answering." : ""} Read everything again</span>
		</button>
	);
}

interface PaletteAction {
	id: string;
	label: string;
	group: string;
	hint?: string;
	icon: LucideIcon;
	run: () => void;
}

function CommandPalette({ nav, period, onClose }: { nav: Nav; period: boolean; onClose: () => void }) {
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(0);
	const [theme, setTheme] = useThemePreference();
	const actions = useMemo<PaletteAction[]>(() => {
		const pages = nav.flatMap(group =>
			group.items.map(item => ({
				id: `page:${item.page}`,
				label: item.label,
				group: group.label,
				hint: `G ${item.key.toUpperCase()}`,
				icon: item.icon,
				run: () => navigate(`#/${item.page}`),
			})),
		);
		const periods = period
			? PERIODS.map((d, i) => ({
					id: `period:${d}`,
					label: `Show last ${d} days`,
					group: "Period",
					hint: String(i + 1),
					icon: ChartColumn,
					run: () => choosePeriod(d),
				}))
			: [];
		const nextTheme = THEMES[theme].next;
		return [
			...pages,
			...periods,
			{ id: "refresh", label: "Refresh current page", group: "Actions", icon: HeartPulse, run: () => changed() },
			{ id: "theme", label: `Switch theme to ${nextTheme}`, group: "Actions", icon: THEMES[nextTheme].icon, run: () => setTheme(nextTheme) },
		];
	}, [nav, period, theme, setTheme]);

	const needle = query.trim().toLowerCase();
	const shown = useMemo(
		() => (needle ? actions.filter(a => a.label.toLowerCase().includes(needle) || a.group.toLowerCase().includes(needle)) : actions),
		[actions, needle],
	);
	useEffect(() => setSelected(0), [needle]);

	const pick = (action: PaletteAction | undefined) => {
		if (!action) return;
		onClose();
		action.run();
	};

	return (
		<Dialog className="palette-dialog" title="Quick jump" onClose={onClose}>
			<div className="dialog-body palette-body">
				<div className="palette-search">
					<Search size={15} aria-hidden />
					<input
						type="search"
						className="input"
						placeholder="Jump to a page or action…"
						value={query}
						data-autofocus
						onChange={event => setQuery(event.target.value)}
						onKeyDown={event => {
							if (event.key === "ArrowDown") {
								event.preventDefault();
								setSelected(i => (shown.length ? (i + 1) % shown.length : 0));
							} else if (event.key === "ArrowUp") {
								event.preventDefault();
								setSelected(i => (shown.length ? (i - 1 + shown.length) % shown.length : 0));
							} else if (event.key === "Enter") {
								event.preventDefault();
								pick(shown[selected]);
							}
						}}
					/>
				</div>
				<ul className="palette-list" role="listbox" aria-label="Matching pages and actions">
					{shown.length === 0 ? (
						<li className="palette-empty muted">No match for “{query.trim()}”.</li>
					) : (
						shown.map((action, index) => (
							<li key={action.id} role="option" aria-selected={index === selected}>
								<button
									type="button"
									className={index === selected ? "palette-item palette-item-active" : "palette-item"}
									onMouseEnter={() => setSelected(index)}
									onClick={() => pick(action)}
								>
									<action.icon size={15} aria-hidden />
									<span className="palette-label">{action.label}</span>
									<span className="palette-group">{action.group}</span>
									{action.hint && <kbd>{action.hint}</kbd>}
								</button>
							</li>
						))
					)}
				</ul>
			</div>
		</Dialog>
	);
}

function Sidebar({ me, page, onPick }: { me: Me; page: PageId; onPick?: () => void }) {
	const [shortcuts, setShortcuts] = useShortcutsSetting();
	return (
		<div className="sidebar">
			<nav className="nav" aria-label="Pages">
				{(me.rights === "member" ? MEMBER_NAV : ADMIN_NAV).map(group => (
					<div key={group.label} className="nav-group">
						<div className="nav-heading">{group.label}</div>
						<ul>
							{group.items.map(item => (
								<li key={item.page}>
									<a className="nav-row" href={`#/${item.page}`} aria-current={item.page === page ? "page" : undefined} aria-keyshortcuts={shortcuts ? `g ${item.key}` : undefined} onClick={onPick}>
										<item.icon size={15} aria-hidden />
										<span>{item.label}</span>
										{shortcuts && <kbd aria-hidden="true">G {item.key.toUpperCase()}</kbd>}
									</a>
								</li>
							))}
						</ul>
					</div>
				))}
			</nav>
			<div className="sidebar-foot">
				<div>
					<strong>{me.name}</strong>, {ROLE_WORDS[me.role]}
					{me.rights !== me.role && " (not confirmed)"}
				</div>
				{shortcuts && (
					<>
						<div>
							<span className="kbd">1</span> – <span className="kbd">3</span> period
						</div>
						<div>
							<span className="kbd">G</span> then a letter to jump
						</div>
					</>
				)}
				<label className="check">
					<input type="checkbox" checked={shortcuts} onChange={event => setShortcuts(event.target.checked)} />
					<span>Keyboard shortcuts</span>
				</label>
				<button type="button" className="btn btn-ghost btn-small" onClick={signOut}>
					<LogOut size={14} aria-hidden /> Sign out
				</button>
			</div>
		</div>
	);
}

interface ShellProps {
	me: Me;
	page: PageId;
	/** Changes when another thing is shown. */
	path: string;
	/** Whether what is shown has numbers over a period. */
	period: boolean;
	children: ReactNode;
}

export function Shell({ me, page, path, period, children }: ShellProps) {
	const [menu, setMenu] = useState(false);
	const [palette, setPalette] = useState(false);
	const [scrolled, setScrolled] = useState(false);
	const offline = useStore("offline");
	const visit = useStore("visit");
	const days = useStore("days");
	const main = useRef<HTMLElement>(null);
	const shown = useRef(path);
	const nav = me.rights === "member" ? MEMBER_NAV : ADMIN_NAV;
	const openPalette = useCallback(() => setPalette(true), []);
	const chord = useShortcuts(me.rights === "member" ? MEMBER_KEYS : ADMIN_KEYS, period, openPalette);

	useEffect(() => {
		const onScroll = () => setScrolled(window.scrollY > 4);
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, []);

	// A new page starts at its top, and a screen reader is told where it is.
	useEffect(() => {
		if (shown.current === path) return;
		shown.current = path;
		window.scrollTo(0, 0);
		main.current?.focus({ preventScroll: true });
	}, [path]);

	return (
		<div className="app" data-chord={chord || undefined}>
			<div className="ambient" aria-hidden="true" />
			<a
				className="skip"
				href="#main"
				onClick={event => {
					// The address holds the route, so the link may not change it.
					event.preventDefault();
					main.current?.focus();
				}}
			>
				Skip to the content
			</a>
			<header className="topbar" data-scrolled={scrolled}>
				<button type="button" className="btn btn-ghost btn-icon topbar-menu" onClick={() => setMenu(true)} aria-label="Open the menu">
					<Menu size={18} aria-hidden />
				</button>
				<div className="brand">
					<Mark />
					<span className="brand-name">omp</span>
					<span className="brand-slash">/</span>
					<span className="brand-title">mesh</span>
				</div>
				<div className="topbar-spacer" />
				<button type="button" className="btn btn-ghost btn-small palette-trigger" onClick={openPalette} title="Quick jump (⌘K / Ctrl+K)" aria-label="Quick jump">
					<Search size={13} aria-hidden />
					<span className="palette-trigger-text">Jump</span>
					<kbd>⌘K</kbd>
				</button>
				<LiveChip />
				{period && <Segmented label="Period" options={PERIOD_OPTIONS} value={String(days)} onChange={value => choosePeriod(Number(value) as Days)} />}
				<ThemeButton />
			</header>
			<Sidebar me={me} page={page} />
			{menu && (
				<Dialog className="drawer" title="Menu" onClose={() => setMenu(false)}>
					<Sidebar me={me} page={page} onPick={() => setMenu(false)} />
				</Dialog>
			)}
			{palette && <CommandPalette nav={nav} period={period} onClose={() => setPalette(false)} />}
			{chord && (
				<div className="chord-pill" role="status" aria-live="polite">
					<kbd>G</kbd> then press a highlighted letter…
				</div>
			)}
			<main className="shell-panel" id="main" ref={main} tabIndex={-1}>
				<div className="shell-content">
					{offline && (
						<div className="offline">
							<Failed message="The relay is not answering. What you see may be out of date. Check that it is running; this page tries again by itself." />
						</div>
					)}
					{me.rights !== me.role && (
						<div className="offline">
							<Banner
								tone="note"
								action={
									<button type="button" className="btn btn-small" onClick={() => goWithout(me, false)}>
										Confirm with passkey
									</button>
								}
							>
								You have a member’s rights here until you confirm with your passkey.
							</Banner>
						</div>
					)}
					{visit && (
						<div className="offline" role="status">
							<Banner
								tone="warn"
								action={
									<button type="button" className="btn btn-small" onClick={() => cameBack(undefined)}>
										Dismiss
									</button>
								}
							>
								{outcomeText(visit)}
							</Banner>
						</div>
					)}
					{children}
				</div>
			</main>
			<Toast />
		</div>
	);
}

function Toast() {
	const notice = useStore("notice");
	const [paused, setPaused] = useState(false);
	useEffect(() => {
		if (!notice || paused) return;
		const timer = setTimeout(dismissNotice, 8000);
		return () => clearTimeout(timer);
	}, [notice, paused]);
	return (
		<div className="toast-host" role="status">
			{notice && (
				<div className="toast" key={notice.id} onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
					<span>{notice.text}</span>
					<button type="button" className="btn btn-ghost btn-icon" onClick={dismissNotice} aria-label="Dismiss">
						<X size={14} aria-hidden />
					</button>
				</div>
			)}
		</div>
	);
}
