export type Machine = "laptop" | "desk" | "server";
export const MACHINES: readonly Machine[] = ["laptop", "desk", "server"];

/** In cells from the top left. `near`: 1 is all there, 0 is gone. */
export interface Body {
	x: number;
	y: number;
	r: number;
	near: number;
}

export interface Scene {
	worlds: Record<Machine, Body>;
	relay: Body;
	/** How visible the ways between them are, and the conversations on their rims. */
	ways: number;
}

/** Sections of the landing page name the one they are seen against. */
export type SceneName = "hero" | "talk" | "moves" | "team" | "relay" | "console" | "start" | "close";

/** On a narrow screen text takes the whole width: two worlds only show their rims, one at each side. */
function beside(w: number, h: number, left: { machine: Machine; y: number }, right: { machine: Machine; y: number }): Scene {
	const gone: Body = { x: w * 0.5, y: -h * 0.3, r: w * 0.04, near: 0 };
	const worlds = { laptop: gone, desk: gone, server: gone };
	worlds[left.machine] = { x: -w * 0.53, y: h * left.y, r: w * 0.62, near: 1 };
	worlds[right.machine] = { x: w * 1.53, y: h * right.y, r: w * 0.62, near: 1 };
	return { worlds, relay: gone, ways: 0 };
}

/**
 * Where everything stands for a sky of `w` by `h` cells. Wide skies keep the side free where the text stands, narrow ones
 * the middle.
 */
export const SCENES: Record<SceneName, (w: number, h: number) => Scene> = {
	hero: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						// On a screen that is not wide it is smaller, or the text beside it would stand on it.
						laptop: { x: w * 0.99, y: h * 1.52, r: Math.min(h * 0.94, w * 0.59), near: 1 },
						desk: { x: w * 0.875, y: h * 0.235, r: Math.min(h * 0.15, w * 0.1), near: 1 },
						server: { x: w * 0.625, y: h * 0.17, r: Math.min(h * 0.045, w * 0.03), near: 0.95 },
					},
					relay: { x: w * 0.735, y: h * 0.43, r: Math.min(h * 0.036, w * 0.026), near: 1 },
					ways: 1,
				}
			: {
					worlds: {
						laptop: { x: w * 1.04, y: -h * 0.01, r: w * 0.6, near: 1 },
						desk: { x: w * 0.13, y: h * 0.2, r: w * 0.115, near: 1 },
						server: { x: w * 0.1, y: h * 0.335, r: w * 0.036, near: 1 },
					},
					relay: { x: w * 0.43, y: h * 0.295, r: w * 0.036, near: 1 },
					ways: 1,
				},
	talk: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: -w * 0.1, y: h * 1.2, r: h * 0.72, near: 1 },
						desk: { x: w * 1.1, y: -h * 0.12, r: h * 0.66, near: 1 },
						server: { x: w * 0.93, y: h * 0.93, r: h * 0.045, near: 0.8 },
					},
					relay: { x: w * 0.5, y: h * 0.62, r: h * 0.034, near: 1 },
					ways: 0.9,
				}
			: beside(w, h, { machine: "laptop", y: 0.97 }, { machine: "desk", y: 0.14 }),
	moves: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: -w * 0.16, y: h * 1.16, r: h * 0.5, near: 0.9 },
						desk: { x: w * 1.16, y: h * 0.66, r: Math.min(h * 0.58, w * 0.46), near: 1 },
						server: { x: w * 0.06, y: h * 0.16, r: h * 0.03, near: 0.85 },
					},
					relay: { x: w * 0.5, y: -h * 0.12, r: h * 0.03, near: 0 },
					ways: 0,
				}
			: beside(w, h, { machine: "server", y: 0.2 }, { machine: "desk", y: 0.62 }),
	// Here each world is a person, and all of them are seen whole.
	team: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: w * 0.1, y: h * 0.25, r: Math.min(h * 0.17, w * 0.1), near: 1 },
						desk: { x: w * 0.91, y: h * 0.29, r: Math.min(h * 0.17, w * 0.1), near: 1 },
						server: { x: w * 0.755, y: h * 0.135, r: Math.min(h * 0.045, w * 0.028), near: 0.95 },
					},
					// Between the two desks: below the section's padding, its title with the space beneath, and half a desk.
					relay: { x: w * 0.5, y: Math.min(63, h * 0.17) + Math.min(21, h * 0.06) + 118, r: Math.min(h * 0.034, 13), near: 1 },
					ways: 1,
				}
			: beside(w, h, { machine: "laptop", y: 0.5 }, { machine: "desk", y: 0.93 }),
	relay: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: w * 1.02, y: h * 1.12, r: h * 0.26, near: 0.95 },
						desk: { x: w * 0.97, y: h * 0.1, r: h * 0.1, near: 0.95 },
						server: { x: w * 0.47, y: h * 0.12, r: h * 0.035, near: 0.85 },
					},
					relay: { x: w * 0.725, y: h * 0.5, r: Math.min(h * 0.2, w * 0.13), near: 1 },
					ways: 0.8,
				}
			: {
					worlds: {
						laptop: { x: w * 1.05, y: h * 0.52, r: w * 0.2, near: 0.9 },
						desk: { x: -w * 0.04, y: h * 0.42, r: w * 0.12, near: 0.9 },
						server: { x: w * 0.8, y: h * 0.09, r: w * 0.035, near: 0.7 },
					},
					relay: { x: w * 0.5, y: h * 0.27, r: w * 0.2, near: 1 },
					ways: 0.6,
				},
	console: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: w * 1.12, y: -h * 0.18, r: Math.min(h * 0.62, w * 0.5), near: 1 },
						desk: { x: w * 0.04, y: h * 0.12, r: h * 0.04, near: 0.85 },
						server: { x: -w * 0.1, y: h * 1.18, r: Math.min(h * 0.66, w * 0.56), near: 1 },
					},
					relay: { x: w * 0.5, y: h * 0.4, r: h * 0.03, near: 0 },
					ways: 0,
				}
			: beside(w, h, { machine: "server", y: 0.9 }, { machine: "laptop", y: 0.12 }),
	start: (w, h) =>
		w / h > 1.05
			? {
					worlds: {
						laptop: { x: w * 1.08, y: h * 1.36, r: Math.min(h * 0.86, w * 0.7), near: 1 },
						desk: { x: -w * 0.12, y: -h * 0.16, r: Math.min(h * 0.48, w * 0.44), near: 1 },
						server: { x: w * 0.93, y: h * 0.17, r: h * 0.035, near: 0.85 },
					},
					relay: { x: w * 0.6, y: h * 0.4, r: h * 0.02, near: 0 },
					ways: 0,
				}
			: beside(w, h, { machine: "desk", y: 0.08 }, { machine: "laptop", y: 0.95 }),
	close: (w, h) => {
		const horizon = Math.max(w * 0.95, h);
		const wide = w / h > 1.05;
		return {
			worlds: {
				laptop: { x: w * 0.5, y: h * 0.76 + horizon, r: horizon, near: 1 },
				desk: { x: w * 0.12, y: h * (wide ? 0.3 : 0.17), r: Math.min(w, h) * 0.085, near: 1 },
				server: { x: w * 0.89, y: h * (wide ? 0.4 : 0.14), r: Math.min(w, h) * 0.045, near: 1 },
			},
			relay: { x: w * 0.5, y: h * 0.2, r: Math.min(w, h) * 0.045, near: 1 },
			ways: 1,
		};
	},
};

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const glide = (a: Body, b: Body, t: number): Body => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), r: mix(a.r, b.r, t), near: mix(a.near, b.near, t) });

/** The way from one scene to the next. What has far to go dissolves where it is and forms again where it is wanted. */
function pass(a: Body, b: Body, t: number, far: number): Body {
	if (Math.hypot(b.x - a.x, b.y - a.y) < far) return glide(a, b, t);
	return t < 0.5 ? { ...a, near: a.near * (1 - t * 2) } : { ...b, near: b.near * (t * 2 - 1) };
}

export function between(a: Scene, b: Scene, t: number, w: number): Scene {
	const far = w * 0.42;
	return {
		worlds: { laptop: pass(a.worlds.laptop, b.worlds.laptop, t, far), desk: pass(a.worlds.desk, b.worlds.desk, t, far), server: pass(a.worlds.server, b.worlds.server, t, far) },
		relay: pass(a.relay, b.relay, t, far),
		ways: Math.max(0, mix(a.ways, b.ways, t) - Math.sin(Math.PI * t)),
	};
}

/** What is shown runs after what is wanted. Something that jumped is there at once: it had dissolved before. */
export function follow(shown: Scene, wanted: Scene, t: number, w: number): Scene {
	const one = (a: Body, b: Body) => (Math.hypot(b.x - a.x, b.y - a.y) > w * 0.42 ? { ...b, near: Math.min(a.near, b.near) } : glide(a, b, t));
	return {
		worlds: { laptop: one(shown.worlds.laptop, wanted.worlds.laptop), desk: one(shown.worlds.desk, wanted.worlds.desk), server: one(shown.worlds.server, wanted.worlds.server) },
		relay: one(shown.relay, wanted.relay),
		ways: mix(shown.ways, wanted.ways, t),
	};
}
