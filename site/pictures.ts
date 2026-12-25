/**
 * Draws the pictures in `site/public/` that come from the sky itself: `bun site/pictures.ts`, after a change to
 * `client/sky/` or to the title of the landing page. Needs Chrome or Chromium; `BUN_CHROME_PATH` names one elsewhere.
 * The pictures of the console (`public/shots/`) are taken by hand from a relay with an invented company, see
 * `packages/relay/src/seed-demo.ts`.
 */
import { join } from "node:path";

const HERE = import.meta.dir;
const OUT = join(HERE, "public");
const chrome = process.env.BUN_CHROME_PATH ?? ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].map(name => Bun.which(name)).find(Boolean);
if (!chrome) throw new Error("no Chrome or Chromium found; set BUN_CHROME_PATH to one");

/** Runs in the page: one still frame of a scene, as a PNG with a pixel for each cell. */
const ENTRY = `
import { SCENES } from ${JSON.stringify(join(HERE, "client/sky/scenes.ts"))};
import { createSky } from ${JSON.stringify(join(HERE, "client/sky/sky.ts"))};

// The rim of one world from side to side, where a page of the documentation ends.
SCENES.console = (w, h) => ({
	worlds: { laptop: { x: w * 0.5, y: h * 0.62 + w * 1.15, r: w * 1.15, near: 1 }, desk: { x: 0, y: 0, r: 1, near: 0 }, server: { x: 0, y: 0, r: 1, near: 0 } },
	relay: { x: w * 0.42, y: -h * 9, r: 1, near: 0 },
	ways: 0,
});

globalThis.still = (scene, width, height, paint) => new Promise((done, fail) => {
	const canvas = document.createElement("canvas");
	canvas.style.cssText = "position:fixed;inset:0;width:" + width + "px;height:" + height + "px";
	document.body.append(canvas);
	const sky = createSky(canvas, true);
	if (!sky) return fail(new Error("no WebGL 2 here"));
	sky.aim(scene, scene, 0);
	sky.onFrame(() => {
		const copy = document.createElement("canvas");
		[copy.width, copy.height] = [canvas.width, canvas.height];
		const context = copy.getContext("2d");
		context.drawImage(canvas, 0, 0);
		const image = context.getImageData(0, 0, copy.width, copy.height);
		const { data } = image;
		for (let i = 0; i < data.length; i += 4) {
			const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
			const most = Math.max(r, g, b);
			const gray = most - Math.min(r, g, b) < 40;
			// A few shades are enough, and make a picture of noise a third as large.
			const flat = value => Math.min(255, Math.round(value / 34) * 34);
			if (paint === "page") for (const k of [0, 1, 2]) data[i + k] = most < 20 ? Math.round(data[i + k] / 6) * 6 : flat(data[i + k]);
			else if (most < 26) data[i + 3] = 0;
			else if (paint === "light") {
				// On paper the dust is ink, and what is dark inside the world is the paper.
				if (gray) [data[i], data[i + 1], data[i + 2], data[i + 3]] = [20, 18, 22, flat(most * 0.5)];
				else if (most < 90) data[i + 3] = 0;
				else for (const k of [0, 1, 2]) data[i + k] = flat(data[i + k] * 0.86);
			} else for (const k of [0, 1, 2]) data[i + k] = flat(data[i + k]);
		}
		context.putImageData(image, 0, 0);
		canvas.remove();
		done(copy.toDataURL("image/png"));
	});
	sky.run(true);
});
`;

const work = join(HERE, "dist-pictures.ts");
await Bun.write(work, ENTRY);
const built = await Bun.build({ entrypoints: [work], target: "browser", format: "iife" });
await Bun.file(work).delete();
const script = await built.outputs[0]!.text();

const font = async (name: string) => `data:font/woff2;base64,${(await Bun.file(Bun.resolveSync(`@fontsource-variable/geist/files/${name}`, HERE)).bytes()).toBase64()}`;
const mark = (await Bun.file(join(OUT, "favicon.svg")).text()).trim();
const page = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Geist; font-weight: 100 900; src: url(${await font("geist-latin-wght-normal.woff2")}); }
* { margin: 0; box-sizing: border-box; }
body { background: transparent; }
#card, #icon { position: fixed; inset: 0 auto auto 0; display: none; }
#card { width: 1280px; height: 640px; background: #000 center / 100% 100%; image-rendering: pixelated; color: #f5f4f3; font-family: Geist; }
#card h1 { position: absolute; left: 76px; top: 176px; font-size: 68px; font-weight: 500; letter-spacing: -0.038em; line-height: 1.05; }
#card p { position: absolute; left: 76px; top: 432px; width: 600px; text-wrap: balance; color: #cfcdcb; font-size: 28px; letter-spacing: -0.01em; line-height: 1.4; }
#card em { display: block; padding-bottom: 0.12em; background: linear-gradient(100deg, oklch(73% 0.23 340), oklch(74% 0.15 292) 52%, oklch(83% 0.13 200)); background-clip: text; color: transparent; font-style: normal; width: fit-content; }
#card div { position: absolute; left: 76px; top: 70px; display: flex; gap: 16px; align-items: center; font-size: 32px; font-weight: 600; letter-spacing: -0.02em; }
#card svg { width: 44px; height: 44px; }
#icon { background: #000; }
#icon svg { position: absolute; inset: 17%; width: 66%; height: 66%; }
</style><div id="card"><div>${mark} omp mesh</div><h1>omp-mesh connects<br>the omp instances<em>of a team</em></h1><p>Through a relay you host, within the projects each person has access to</p></div><div id="icon">${mark.replaceAll('"g"', '"i"').replaceAll("#g)", "#i)")}</div><script>${script.replaceAll("</script", "<\\/script")}</script>`;

const html = join(HERE, "dist-pictures.html");
await Bun.write(html, page);
const view = new Bun.WebView({
	backend: { type: "chrome", url: false, path: chrome, argv: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--force-device-scale-factor=1"] },
	width: 1440,
	height: 900,
});

async function store(name: string, base64: string): Promise<void> {
	const bytes = Uint8Array.fromBase64(base64);
	await Bun.write(join(OUT, name), bytes);
	console.log(`${name}: ${Math.round(bytes.length / 1024)} KB`);
}
const still = async (scene: string, width: number, height: number, paint: "page" | "dark" | "light") => (await view.evaluate<string>(`still(${JSON.stringify(scene)}, ${width}, ${height}, ${JSON.stringify(paint)})`)).split(",")[1]!;
const shoot = async (width: number, height: number) => {
	const { data } = await view.cdp<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 } });
	return data;
};

try {
	await view.navigate(`file://${html}`);
	await store("sky.png", await still("hero", 1440, 900, "page"));
	await store("horizon.png", await still("console", 2880, 270, "dark"));
	await store("horizon-light.png", await still("console", 2880, 270, "light"));

	const sky = await still("hero", 1280, 640, "page");
	await view.evaluate(`(async () => { const card = document.getElementById("card"); card.style.backgroundImage = "url(data:image/png;base64,${sky})"; card.style.display = "block"; await document.fonts.load("500 76px Geist"); await document.fonts.ready; await new Promise(done => setTimeout(done, 200)); return true; })()`);
	await store("og.png", await shoot(1280, 640));
	for (const [name, size] of [["apple-touch-icon.png", 180], ["favicon-32.png", 32]] as const) {
		await view.evaluate(`(() => { document.getElementById("card").style.display = "none"; Object.assign(document.getElementById("icon").style, { display: "block", width: "${size}px", height: "${size}px" }); return new Promise(done => setTimeout(done, 100)); })()`);
		await store(name, await shoot(size, size));
	}
} finally {
	view.close();
	await Bun.file(html).delete();
}
