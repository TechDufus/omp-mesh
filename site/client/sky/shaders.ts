/** Every fragment is one cell of the sky; the canvas is as many pixels as there are cells, and the page scales it up. */
export const SKY_VERTEX = `#version 300 es
in vec2 corner;
void main() {
	gl_Position = vec4(corner, 0.0, 1.0);
}`;

export const SKY_FRAGMENT = `#version 300 es
precision highp float;
// Without this a fragment shader's integers may have 16 bits, as on many phones, and \`hash\` is 0 for every cell.
precision highp int;

uniform vec2 grid;
uniform float time;
/** x, y and radius in cells from the top left, and how much of it there is: 1 all, 0 gone. */
uniform vec4 worlds[3];
uniform vec3 bodies[3];
uniform vec3 depths[3];
uniform vec3 rims[3];
uniform float spins[3];
uniform vec4 relay;
/** A colour that runs through the relay's corona while a message passes. */
uniform vec4 flare;

out vec4 color;

float hash(ivec2 cell, uint salt) {
	uvec2 q = uvec2(cell) * uvec2(1597334673u, 3812015801u) + salt * 2798796415u;
	uint n = (q.x ^ q.y) * 1597334673u;
	n ^= n >> 15;
	n *= 2246822519u;
	n ^= n >> 13;
	return float(n) / 4294967295.0;
}

float smoothNoise(vec2 p, uint salt) {
	ivec2 i = ivec2(floor(p));
	vec2 f = fract(p);
	f = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash(i, salt), hash(i + ivec2(1, 0), salt), f.x), mix(hash(i + ivec2(0, 1), salt), hash(i + ivec2(1, 1), salt), f.x), f.y);
}

float land(vec2 p, uint salt) {
	return 0.55 * smoothNoise(p, salt) + 0.3 * smoothNoise(p * 2.3 + 7.0, salt + 1u) + 0.15 * smoothNoise(p * 5.1 + 3.0, salt + 2u);
}

void main() {
	vec2 at = vec2(gl_FragCoord.x, grid.y - gl_FragCoord.y);
	ivec2 cell = ivec2(at);
	float grain = hash(cell, 1u);

	// Static, and a few stars that are always there.
	vec3 result = vec3(0.05, 0.05, 0.054) * hash(cell, uint(floor(time * 6.0)) % 64u + 40u);
	float star = hash(cell, 2u);
	if (star > 0.99945) result = vec3(0.3 + 0.55 * hash(cell, 3u)) * (0.65 + 0.35 * sin(time * (0.4 + star * 90.0) + grain * 40.0));

	for (int i = 0; i < 3; i++) {
		vec4 world = worlds[i];
		if (world.w <= 0.01 || world.z < 0.5) continue;
		// The relay lights every world: the bright side is the one that faces it.
		vec2 towards = normalize(relay.xy - world.xy);
		vec3 light = normalize(vec3(towards, 0.42));
		vec2 d = (at - world.xy) / world.z;
		float l = length(d);
		uint salt = uint(i) * 16u + 5u;
		float large = smoothstep(50.0, 190.0, world.z);

		// A world that is only partly there lacks cells, not light.
		if (l < 1.0 && hash(cell, salt + 10u) < world.w) {
			vec3 normal = vec3(d, sqrt(1.0 - l * l));
			float lit = dot(normal, light);
			float depth = (1.0 - l) * world.z;
			vec2 place = vec2(atan(normal.x, normal.z) + time * spins[i], asin(clamp(normal.y + normal.x * 0.22, -1.0, 1.0)));
			float ground = land(place * vec2(3.2, 5.4), salt);
			float speck = hash(cell, salt + 4u);
			// How many cells burn: most at the rim, ever fewer towards the inside of a world that fills the screen.
			float burn = smoothstep(-0.22, 0.8, lit) * (0.5 + 0.75 * ground) * mix(1.0, mix(1.15, 0.2, smoothstep(0.0, 0.5, 1.0 - l)), large);
			vec3 surface = grain < burn ? bodies[i] * (0.72 + 0.42 * speck) : depths[i] * (0.25 + 0.75 * speck) * (0.3 + 0.9 * smoothstep(-0.4, 0.7, lit));
			// The air at the edge: whole cells of the rim's colour, frayed on the inside.
			float air = (1.0 - depth / (2.2 + min(world.z * 0.016, 4.0))) * smoothstep(-0.3, 0.3, lit);
			if (air > hash(cell, salt + 6u) * 0.7) surface = rims[i] * (0.84 + 0.22 * speck);
			result = surface;
		} else if (l >= 1.0) {
			// Dust, thickest at the lit edge and drifting on.
			float away = (l - 1.0) * world.z;
			float side = 0.16 + 0.84 * smoothstep(-0.5, 0.7, dot(d / l, towards));
			float reach = 4.0 + min(world.z, 290.0) * 0.13;
			float dense = (0.5 * exp(-away / (reach * 0.3)) + 0.12 * exp(-away / (reach * 0.9)) + 0.005 * exp(-away / (reach * 2.6))) * side;
			ivec2 blown = cell + ivec2(floor(vec2(time * (1.1 + float(i) * 0.4), time * (0.8 - float(i) * 0.25))));
			if (hash(blown, salt + 7u) < dense * world.w) {
				float bright = 0.35 + 0.75 * hash(blown, salt + 8u);
				vec3 tone = hash(blown, salt + 9u) < 0.12 ? rims[i] : vec3(0.97);
				result = max(result, tone * bright);
			}
		}
	}

	// The relay: a black disc in front of a light. Its corona has the colour of the world on that side.
	if (relay.w > 0.01 && relay.z > 0.5) {
		vec2 d = at - relay.xy;
		float l = length(d);
		float away = l - relay.z;
		vec2 way = d / max(l, 0.001);
		vec3 tint = vec3(0.12);
		float sum = 0.12;
		for (int i = 0; i < 3; i++) {
			float share = pow(max(0.0, 0.5 + 0.5 * dot(way, normalize(worlds[i].xy - relay.xy))), 5.0) * worlds[i].w;
			tint += mix(bodies[i], rims[i], 0.25) * share;
			sum += share;
		}
		tint /= sum;
		if (away < -0.5) {
			result = vec3(0.0);
		} else if (away < 0.9 + relay.z * 0.018) {
			result = mix(tint, vec3(1.0), 0.78) * relay.w;
		} else {
			float reach = 3.0 + relay.z * 0.42;
			float pulse = flare.w * exp(-abs(away - (1.0 - flare.w) * reach * 1.6) / (reach * 0.4));
			float dense = (0.85 * exp(-away / (reach * 0.36)) + 0.34 * exp(-away / reach) + pulse * 0.6) * relay.w;
			// Each cell of it changes in its own time.
			float beat = hash(cell, 90u);
			uint turn = uint(floor(time * (0.7 + beat) + beat * 17.0)) % 512u;
			if (hash(cell, 100u + turn) < dense * smoothstep(reach * 3.4, reach * 1.2, away)) {
				float bright = (0.4 + 0.6 * hash(cell, 700u + turn)) * (0.35 + 0.75 * exp(-away / reach));
				result = max(result, mix(tint, flare.rgb, min(1.0, pulse * 1.4)) * bright * 1.25);
			}
		}
	}
	color = vec4(result, 1.0);
}`;

/** Ways, messages and crosses: single cells or small squares, placed from outside. */
export const POINT_VERTEX = `#version 300 es
in vec3 place;
in vec4 paint;
uniform vec2 grid;
out vec4 tint;
void main() {
	vec2 at = (floor(place.xy) + 0.5) / grid * 2.0 - 1.0;
	gl_Position = vec4(at.x, -at.y, 0.0, 1.0);
	gl_PointSize = place.z;
	tint = paint;
}`;

export const POINT_FRAGMENT = `#version 300 es
precision mediump float;
in vec4 tint;
out vec4 color;
void main() {
	color = vec4(tint.rgb * tint.a, tint.a);
}`;
