import { between, follow, type Machine, MACHINES, type Scene, type SceneName, SCENES } from "./scenes";
import { POINT_FRAGMENT, POINT_VERTEX, SKY_FRAGMENT, SKY_VERTEX } from "./shaders";

type Rgb = readonly [number, number, number];

/** Body, its unlit depth and the air at its rim. The laptop's is the planet of omp.sh. */
const PAINT: Record<Machine, { body: Rgb; depth: Rgb; rim: Rgb; spin: number }> = {
	laptop: { body: [0.95, 0.32, 0.75], depth: [0.25, 0, 0.16], rim: [0.48, 0.55, 1], spin: 0.007 },
	desk: { body: [0.08, 0.76, 0.86], depth: [0, 0.17, 0.21], rim: [0.72, 1, 0.94], spin: 0.02 },
	server: { body: [0.58, 0.4, 0.98], depth: [0.11, 0.03, 0.26], rim: [1, 0.56, 0.92], spin: -0.026 },
};
const CELL = 3;
/** Pixels that move in steps look right at half the screen's rate, and cost half as much. */
const FRAME_MS = 1000 / 30;
const FLIGHT_S = 1.7;
const TAIL = 30;

export interface Spot {
	x: number;
	y: number;
}

/** A conversation: it sits on its machine's rim, `lean` radians from the point that faces the relay. */
export interface Satellite {
	machine: Machine;
	n: number;
	lean: number;
}

export const SATELLITES: readonly Satellite[] = [
	{ machine: "laptop", n: 1, lean: -0.06 },
	{ machine: "laptop", n: 2, lean: 0.3 },
	{ machine: "desk", n: 1, lean: 0.12 },
	{ machine: "desk", n: 2, lean: 1.35 },
	{ machine: "server", n: 1, lean: 0 },
];

interface Flight {
	from: Machine;
	to: Machine;
	start: number;
	landed: () => void;
}

export interface Sky {
	/** Mixes two scenes; what is shown follows softly. */
	aim(a: SceneName, b: SceneName, t: number): void;
	/** A message crosses from one world to the other, through the relay. Resolves when it lands. */
	send(from: Machine, to: Machine): Promise<void>;
	/**
	 * Called after each frame with where each of {@link SATELLITES} stands, in page pixels, how visible they are, and the
	 * relay's lowest point.
	 */
	onFrame(place: (spots: Spot[], ways: number, relay: Spot) => void): void;
	/** Drawing stops while nobody can see it. */
	run(on: boolean): void;
}

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
	const made = gl.createProgram();
	for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
		const shader = gl.createShader(type);
		if (!shader) throw new Error("no shader");
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
		gl.attachShader(made, shader);
	}
	gl.linkProgram(made);
	if (!gl.getProgramParameter(made, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(made) ?? "program");
	return made;
}

/** Where a conversation sits now: it sways a little on the rim, as the world turns. */
function seat({ worlds, relay }: Scene, { machine, lean }: Satellite, now: number): Spot {
	const { x, y, r } = worlds[machine];
	const sway = Math.sin(now * 0.16 + lean * 9) * Math.min(0.05, 7 / Math.max(r, 1));
	// On a world that fills the screen a small angle is a long way.
	const angle = Math.atan2(relay.y - y, relay.x - x) + lean * Math.min(1, 95 / Math.max(r, 1)) + sway;
	return { x: x + Math.cos(angle) * r, y: y + Math.sin(angle) * r };
}

/** A point on the way from a seat to the relay's edge, bent a little so that ways read as orbits. */
function along(from: Spot, relay: { x: number; y: number; r: number }, t: number, side: number): Spot {
	const [dx, dy] = [relay.x - from.x, relay.y - from.y];
	const length = Math.hypot(dx, dy) || 1;
	const end = { x: relay.x - (dx / length) * relay.r, y: relay.y - (dy / length) * relay.r };
	const bend = Math.min(length * 0.2, 46) * side;
	const middle = { x: (from.x + end.x) / 2 - (dy / length) * bend, y: (from.y + end.y) / 2 + (dx / length) * bend };
	const u = 1 - t;
	return { x: u * u * from.x + 2 * u * t * middle.x + t * t * end.x, y: u * u * from.y + 2 * u * t * middle.y + t * t * end.y };
}

const SIDE: Record<Machine, number> = { laptop: 1, desk: -1, server: 1 };
const WHITE: Rgb = [1, 1, 1];
const PINK: Rgb = [1, 0.55, 0.84];
/** Crosses that twinkle, as parts of the sky's width and height. */
const CROSSES = [[0.045, 0.31], [0.11, 0.86], [0.3, 0.1], [0.42, 0.93], [0.55, 0.36], [0.665, 0.71], [0.93, 0.47], [0.79, 0.06], [0.215, 0.56]] as const;

/** Undefined where the browser has no WebGL 2: the picture behind the canvas stays. */
export function createSky(canvas: HTMLCanvasElement, still: boolean): Sky | undefined {
	const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "low-power" });
	if (!gl) return undefined;

	const sky = program(gl, SKY_VERTEX, SKY_FRAGMENT);
	const points = program(gl, POINT_VERTEX, POINT_FRAGMENT);
	const at = (of: WebGLProgram, name: string) => gl.getUniformLocation(of, name);
	const uniforms = { grid: at(sky, "grid"), time: at(sky, "time"), worlds: at(sky, "worlds"), relay: at(sky, "relay"), flare: at(sky, "flare"), pointGrid: at(points, "grid") };

	const cover = gl.createVertexArray();
	gl.bindVertexArray(cover);
	gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	const corner = gl.getAttribLocation(sky, "corner");
	gl.enableVertexAttribArray(corner);
	gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);

	const sprites = gl.createVertexArray();
	const buffer = gl.createBuffer();
	gl.bindVertexArray(sprites);
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	const [place, paint] = [gl.getAttribLocation(points, "place"), gl.getAttribLocation(points, "paint")];
	gl.enableVertexAttribArray(place);
	gl.vertexAttribPointer(place, 3, gl.FLOAT, false, 28, 0);
	gl.enableVertexAttribArray(paint);
	gl.vertexAttribPointer(paint, 4, gl.FLOAT, false, 28, 12);

	gl.useProgram(sky);
	gl.uniform3fv(at(sky, "bodies"), MACHINES.flatMap(name => [...PAINT[name].body]));
	gl.uniform3fv(at(sky, "depths"), MACHINES.flatMap(name => [...PAINT[name].depth]));
	gl.uniform3fv(at(sky, "rims"), MACHINES.flatMap(name => [...PAINT[name].rim]));
	gl.uniform1fv(at(sky, "spins"), MACHINES.map(name => PAINT[name].spin));
	gl.enable(gl.BLEND);

	let [w, h] = [0, 0];
	let aimed: { a: SceneName; b: SceneName; t: number } = { a: "hero", b: "hero", t: 0 };
	let shown: Scene | undefined;
	let flights: Flight[] = [];
	let placed: (spots: Spot[], ways: number, relay: Spot) => void = () => {};
	let running = false;
	let frame = 0;
	let last = 0;
	const began = performance.now();

	function resize() {
		w = Math.max(1, Math.ceil(canvas.clientWidth / CELL));
		h = Math.max(1, Math.ceil(canvas.clientHeight / CELL));
		if (canvas.width === w && canvas.height === h) return;
		canvas.width = w;
		canvas.height = h;
		shown = undefined;
	}

	const first = (machine: Machine): Satellite => SATELLITES.find(one => one.machine === machine)!;

	function marks(scene: Scene, now: number): Float32Array<ArrayBuffer> {
		const out: number[] = [];
		const put = (x: number, y: number, size: number, [r, g, b]: Rgb, alpha: number) => {
			if (alpha > 0.01) out.push(x, y, size, r, g, b, alpha);
		};

		for (const [i, [x, y]] of CROSSES.entries()) {
			const step = Math.floor(now * 1.6 + i * 2.7) % 9;
			const alpha = still ? 0.6 : [1, 1, 0.75, 0.45, 0.2, 0.2, 0.45, 0.75, 1][step]!;
			const [cx, cy] = [Math.round(x * w), Math.round(y * h)];
			for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) put(cx + dx, cy + dy, 1, dx === 0 && dy === 0 ? WHITE : PINK, alpha * (dx === 0 && dy === 0 ? 1 : 0.8));
		}

		// The ways: a cell every few, moving towards the relay.
		for (const machine of MACHINES) {
			const from = seat(scene, first(machine), now);
			const steps = Math.max(12, Math.round(Math.hypot(scene.relay.x - from.x, scene.relay.y - from.y) / 4));
			const drift = still ? 0 : (now * 1.1) % 1;
			for (let i = 0; i < steps; i++) {
				const spot = along(from, scene.relay, (i + drift) / steps, SIDE[machine]);
				put(spot.x, spot.y, 1, PAINT[machine].rim, 0.55 * scene.ways * scene.worlds[machine].near);
			}
		}

		for (const { from, to, start } of flights) {
			const t = (now - start) / FLIGHT_S;
			const [out1, in1] = [seat(scene, first(from), now), seat(scene, first(to), now)];
			for (let i = TAIL; i >= 0; i--) {
				const back = Math.min(1, t) - i * 0.0085;
				if (back < 0) continue;
				// Out to the relay in the first half, on to the other world in the second; behind the disc in between.
				if (Math.abs(back - 0.5) < 0.035) continue;
				const spot = back < 0.5 ? along(out1, scene.relay, back / 0.465, SIDE[from]) : along(in1, scene.relay, (1 - back) / 0.465, SIDE[to]);
				const glow = 1 - i / TAIL;
				if (i === 0) {
					put(spot.x, spot.y, 5, PAINT[from].body, 0.6 * scene.ways);
					put(spot.x, spot.y, 3, WHITE, scene.ways);
				} else if ((i * 7919) % 10 < glow * 12) {
					put(spot.x + ((i * 31) % 3) - 1, spot.y + ((i * 17) % 3) - 1, i < 9 ? 2 : 1, i < 5 ? WHITE : PAINT[from].body, (0.25 + 0.75 * glow) * scene.ways);
				}
			}
		}
		return new Float32Array(out);
	}

	function draw(stamp: number) {
		if (!gl) return;
		resize();
		const goal = between(SCENES[aimed.a](w, h), SCENES[aimed.b](w, h), aimed.t, w);
		shown = shown && !still ? follow(shown, goal, 0.13, w) : goal;
		const scene = shown;
		const now = (stamp - began) / 1000;

		gl.viewport(0, 0, w, h);
		gl.useProgram(sky);
		gl.blendFunc(gl.ONE, gl.ZERO);
		gl.uniform2f(uniforms.grid, w, h);
		// Not from zero: at the first moment all dust would stand where the noise begins.
		gl.uniform1f(uniforms.time, still ? 300 : 300 + now);
		gl.uniform4fv(uniforms.worlds, MACHINES.flatMap(name => {
			const { x, y, r, near } = scene.worlds[name];
			return [x, y, r, near];
		}));
		gl.uniform4f(uniforms.relay, scene.relay.x, scene.relay.y, scene.relay.r, scene.relay.near);
		const passing = flights.map(({ from, start }) => ({ from, since: (now - start) / FLIGHT_S - 0.47 })).filter(({ since }) => since > 0 && since < 0.5);
		const [tint, strength] = passing[0] ? [PAINT[passing[0].from].body, 1 - passing[0].since * 2] : [WHITE, 0];
		gl.uniform4f(uniforms.flare, tint[0], tint[1], tint[2], strength);
		gl.bindVertexArray(cover);
		gl.drawArrays(gl.TRIANGLES, 0, 3);

		const list = marks(scene, now);
		gl.useProgram(points);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		gl.uniform2f(uniforms.pointGrid, w, h);
		gl.bindVertexArray(sprites);
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.bufferData(gl.ARRAY_BUFFER, list, gl.DYNAMIC_DRAW);
		gl.drawArrays(gl.POINTS, 0, list.length / 7);

		placed(SATELLITES.map(one => {
			const { x, y } = seat(scene, one, now);
			return { x: x * CELL, y: y * CELL };
		}), scene.ways, { x: scene.relay.x * CELL, y: (scene.relay.y + scene.relay.r) * CELL });
		const over = flights.filter(({ start }) => now - start >= FLIGHT_S);
		if (over.length > 0) flights = flights.filter(flight => !over.includes(flight));
		for (const { landed } of over) landed();
	}

	function tick(stamp: number) {
		if (!running) return;
		frame = requestAnimationFrame(tick);
		if (stamp - last < FRAME_MS - 2) return;
		last = stamp;
		draw(stamp);
	}

	// A sky that stands still is drawn again only when something about it changed.
	const redraw = () => {
		if (still && running) requestAnimationFrame(draw);
	};
	new ResizeObserver(redraw).observe(canvas);

	return {
		aim(a, b, t) {
			aimed = { a, b, t };
			redraw();
		},
		send(from, to) {
			if (still || !running) return Promise.resolve();
			return new Promise(landed => flights.push({ from, to, start: (performance.now() - began) / 1000, landed }));
		},
		onFrame(place) {
			placed = place;
		},
		run(on) {
			if (on === running) return;
			running = on;
			cancelAnimationFrame(frame);
			if (!on) {
				// Nobody watches: whoever waits for a landing goes on.
				for (const { landed } of flights) landed();
				flights = [];
			} else if (still) redraw();
			else frame = requestAnimationFrame(tick);
		},
	};
}
