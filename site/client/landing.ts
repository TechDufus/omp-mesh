import { initPlays } from "./plays";
import type { Machine, SceneName } from "./sky/scenes";
import { createSky, SATELLITES, type Sky } from "./sky/sky";
import { initTabs } from "./tabs";

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const root = document.documentElement;
const all = (selector: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(selector)];

/** Whose omp each world stands for, where the sky shows how people are connected. */
const NAMES: Partial<Record<SceneName, Record<Machine, string>>> = {
	hero: { laptop: "alice@laptop.1", desk: "bob@desk.1", server: "alice@server.1" },
	team: { laptop: "alice@laptop.1", desk: "bob@desk.1", server: "carol@desk.2" },
};

/** Conversations as round badges on their machine's rim, and the relay's name beneath it, above the canvas. */
function seatBadges(sky: Sky, holder: HTMLElement): void {
	const badges = SATELLITES.map(({ machine, n }) => {
		const badge = document.createElement("div");
		badge.className = "seat";
		badge.dataset.from = machine;
		badge.append(String(n));
		if (n === 1) {
			for (const [scene, names] of Object.entries(NAMES)) {
				const name = document.createElement("span");
				name.className = "seat-name";
				name.dataset.in = scene;
				name.textContent = names[machine];
				badge.append(name);
			}
		}
		holder.append(badge);
		return badge;
	});
	const relay = document.createElement("div");
	relay.className = "relay-name";
	relay.textContent = "relay";
	holder.append(relay);
	sky.onFrame((spots, ways, foot) => {
		relay.style.transform = `translate(${foot.x.toFixed(1)}px, ${foot.y.toFixed(1)}px) translateX(-50%)`;
		for (const [i, badge] of badges.entries()) {
			const spot = spots[i];
			if (!spot) continue;
			badge.style.transform = `translate(${spot.x.toFixed(1)}px, ${spot.y.toFixed(1)}px)`;
			badge.style.opacity = Math.min(1, ways * 1.4).toFixed(2);
		}
	});
}

/** Lights the badge of the conversation that sends, then the one that gets it. */
async function send(sky: Sky | undefined, from: string, to: string): Promise<void> {
	const lit = (machine: string) => {
		const badge = document.querySelector<HTMLElement>(`.seat[data-from="${machine}"]`);
		if (!badge) return;
		badge.dataset.lit = "";
		setTimeout(() => delete badge.dataset.lit, 700);
	};
	lit(from);
	await sky?.send(from as "laptop", to as "desk");
	lit(to);
}

/** The sky follows the scroll: between the middles of two sections it is between their scenes. */
function follow(sky: Sky | undefined, holder: HTMLElement): void {
	const sections = all("[data-scene]");
	const rail = all("[data-rail]");
	let asked = false;

	const look = () => {
		asked = false;
		const tall = innerHeight;
		const middles = sections.map(section => {
			// A long section holds its scene while it fills the screen.
			return { name: section.dataset.scene as SceneName, start: section.getBoundingClientRect().top, section };
		});
		const line = tall * 0.5;
		const n = Math.max(0, middles.findLastIndex(({ start }) => start <= line));
		const [now, next] = [middles[n]!, middles[n + 1]];
		// The last half screen of a section leads over to the next one.
		const t = next ? Math.min(1, Math.max(0, 1 - (next.start - line) / (tall * 0.5))) : 0;
		// Where nothing is to move by itself, the sky changes once instead of sliding.
		const eased = still ? Math.round(t) : t * t * (3 - 2 * t);
		sky?.aim(now.name, next?.name ?? now.name, eased);
		holder.dataset.scene = eased < 0.3 ? now.name : "";
		root.dataset.past = scrollY > tall * 0.6 ? "hero" : "";

		root.style.setProperty("--progress", String(Math.min(1, scrollY / Math.max(1, root.scrollHeight - tall))));
		const here = middles.findLast(({ start, section }) => start <= tall * 0.45 && section.id !== "")?.section.id;
		for (const link of rail) {
			if (link.dataset.rail === here) link.setAttribute("aria-current", "true");
			else link.removeAttribute("aria-current");
		}
	};
	const ask = () => {
		if (asked) return;
		asked = true;
		requestAnimationFrame(look);
	};
	addEventListener("scroll", ask, { passive: true });
	addEventListener("resize", ask);
	look();
}

/** Messages cross the first screen, between the two machines there that belong to one person: only those write to each other today. */
async function chatter(sky: Sky): Promise<void> {
	const hero = document.querySelector(".hero");
	let seen = true;
	if (hero) new IntersectionObserver(([entry]) => (seen = entry?.isIntersecting ?? false), { threshold: 0.35 }).observe(hero);
	const rest = (ms: number) => new Promise(done => setTimeout(done, ms));
	await rest(900);
	for (let i = 0; ; i++) {
		if (seen && !document.hidden) await (i % 2 === 0 ? send(sky, "laptop", "server") : send(sky, "server", "laptop"));
		await rest(i % 2 === 0 ? 650 : 1700);
	}
}

/** What comes into view rises into place, once. */
function reveal(): void {
	const observer = new IntersectionObserver(
		entries => {
			for (const { isIntersecting, target } of entries) {
				if (!isIntersecting || !(target instanceof HTMLElement)) continue;
				target.dataset.seen = "";
				observer.unobserve(target);
			}
		},
		{ rootMargin: "0px 0px -18% 0px" },
	);
	for (const section of all(".landing > section:not(.hero)")) observer.observe(section);
	root.dataset.motion = "";
}

initTabs();
const holder = document.querySelector<HTMLElement>(".sky");
const canvas = holder?.querySelector("canvas");
if (holder && canvas) {
	let sky: Sky | undefined;
	try {
		sky = createSky(canvas, still);
	} catch (error) {
		console.warn("omp-mesh: no sky", error);
	}
	if (sky) {
		const seats = holder.querySelector<HTMLElement>(".seats");
		if (seats) seatBadges(sky, seats);
		canvas.dataset.live = "";
		sky.run(!document.hidden);
		const live = sky;
		let lost = false;
		document.addEventListener("visibilitychange", () => live.run(!document.hidden && !lost));
		// The graphics card may take its memory back: then the picture behind the canvas stays.
		canvas.addEventListener("webglcontextlost", () => {
			lost = true;
			live.run(false);
			delete canvas.dataset.live;
			seats?.remove();
		});
		if (!still) void chatter(sky);
	}
	follow(sky, holder);
	initPlays(still, (from, to) => send(sky, from, to));
}
if (!still) reveal();
