// Adapted from omp-cloud's dashboard shell (MIT; see ../kit/LICENSE): a rail of pages beside the content, and a drawer
// on narrow screens.
import type { Me } from "@omp-mesh/api";
import { ArrowRightLeft, ChartColumn, FolderGit2, HeartPulse, House, KeyRound, LayoutList, LogOut, type LucideIcon, Menu, MonitorSmartphone, ScrollText, Settings, User, Users, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Dialog } from "../kit/Dialog";
import { Segmented } from "../kit/Segmented";
import { Failed } from "../kit/states";
import { useThemePreference } from "../kit/theme";
import type { PageId } from "./route";
import { api, dismissNotice, explain, notify, signedOut, useStore } from "./store";

interface NavItem {
	page: PageId;
	label: string;
	icon: LucideIcon;
}

const ADMIN_NAV: readonly { label?: string; items: readonly NavItem[] }[] = [
	{
		items: [
			{ page: "overview", label: "Overview", icon: LayoutList },
			{ page: "metrics", label: "Metrics", icon: ChartColumn },
		],
	},
	{
		label: "Who and what",
		items: [
			{ page: "people", label: "People", icon: User },
			{ page: "teams", label: "Teams", icon: Users },
			{ page: "projects", label: "Projects", icon: FolderGit2 },
			{ page: "machines", label: "Machines", icon: MonitorSmartphone },
		],
	},
	{
		label: "Records",
		items: [
			{ page: "deliveries", label: "Deliveries", icon: ArrowRightLeft },
			{ page: "audit", label: "Audit log", icon: ScrollText },
		],
	},
	{
		label: "Relay",
		items: [
			{ page: "keys", label: "Service keys", icon: KeyRound },
			{ page: "health", label: "Health", icon: HeartPulse },
			{ page: "settings", label: "Settings", icon: Settings },
		],
	},
	{ label: "You", items: [{ page: "me", label: "My mesh", icon: House }] },
];

const MEMBER_NAV: typeof ADMIN_NAV = [{ items: [{ page: "me", label: "My mesh", icon: House }] }];

const ROLE_WORDS = { owner: "Owner", admin: "Admin", member: "Member" } as const;

function Mark() {
	return (
		<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<path d="M6 6.5 18 9M6 6.5 10 18M18 9l-8 9" />
			<circle cx="6" cy="6.5" r="3" fill="currentColor" />
			<circle cx="18" cy="9" r="3" fill="currentColor" />
			<circle cx="10" cy="18" r="3" fill="currentColor" />
		</svg>
	);
}

function Rail({ me, page, onPick }: { me: Me; page: PageId; onPick?: () => void }) {
	const [theme, setTheme] = useThemePreference();
	const signOut = () =>
		api("session.close", {}).then(
			() => signedOut("You signed out."),
			(cause: unknown) => notify(explain(cause)),
		);
	return (
		<div className="side">
			<div className="brand">
				<Mark />
				<span>omp-mesh</span>
			</div>
			<nav className="nav" aria-label="Pages">
				{(me.role === "member" ? MEMBER_NAV : ADMIN_NAV).map(group => (
					<div key={group.label ?? "top"} className="nav-group">
						{group.label && <div className="nav-label">{group.label}</div>}
						<ul>
							{group.items.map(item => (
								<li key={item.page}>
									<a href={`#/${item.page}`} aria-current={item.page === page ? "page" : undefined} onClick={onPick}>
										<item.icon size={15} aria-hidden />
										{item.label}
									</a>
								</li>
							))}
						</ul>
					</div>
				))}
			</nav>
			<div className="side-foot">
				<div>
					<strong>{me.name}</strong>, {ROLE_WORDS[me.role].toLowerCase()}
				</div>
				<Segmented
					label="Theme"
					value={theme}
					onChange={setTheme}
					options={[
						{ value: "system", label: "System" },
						{ value: "light", label: "Light" },
						{ value: "dark", label: "Dark" },
					]}
				/>
				<button type="button" className="btn btn-ghost btn-small" onClick={signOut}>
					<LogOut size={14} aria-hidden /> Sign out
				</button>
			</div>
		</div>
	);
}

export function Shell({ me, page, path, children }: { me: Me; page: PageId; path: string; children: ReactNode }) {
	const [menu, setMenu] = useState(false);
	const offline = useStore("offline");
	const main = useRef<HTMLElement>(null);
	const shown = useRef(path);

	// A new page starts at its top, and a screen reader is told where it is.
	useEffect(() => {
		if (shown.current === path) return;
		shown.current = path;
		window.scrollTo(0, 0);
		main.current?.focus({ preventScroll: true });
	}, [path]);

	return (
		<div className="app">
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
			<div className="mobile-bar">
				<button type="button" className="btn btn-ghost btn-icon" onClick={() => setMenu(true)} aria-label="Open the menu">
					<Menu size={18} aria-hidden />
				</button>
				<Mark />
				<span>omp-mesh</span>
			</div>
			<Rail me={me} page={page} />
			{menu && (
				<Dialog
					className="drawer"
					title="Menu"
					onClose={() => setMenu(false)}
				>
					<Rail me={me} page={page} onPick={() => setMenu(false)} />
				</Dialog>
			)}
			<main className="main" id="main" ref={main} tabIndex={-1}>
				{offline && (
					<div className="offline">
						<Failed message="The relay is not answering. What you see may be out of date. Check that it is running; this page tries again by itself." />
					</div>
				)}
				{children}
			</main>
			<Toast />
		</div>
	);
}

function Toast() {
	const notice = useStore("notice");
	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(dismissNotice, 8000);
		return () => clearTimeout(timer);
	}, [notice]);
	return (
		<div className="toast-host" role="status">
			{notice && (
				<div className="toast" key={notice.id}>
					<span>{notice.text}</span>
					<button type="button" className="btn btn-ghost btn-icon" onClick={dismissNotice} aria-label="Dismiss">
						<X size={14} aria-hidden />
					</button>
				</div>
			)}
		</div>
	);
}
