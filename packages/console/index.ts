// The files of the admin console, for the relay to serve. The relay sets the headers.
import { bundled } from "./build" with { type: "macro" };

export interface ConsoleFile {
	/** `Content-Type`. */
	readonly type: string;
	readonly body: string;
	/** The name carries a hash of the content, so it may be cached for ever. */
	readonly immutable: boolean;
}

const TYPES: Readonly<Record<string, string>> = {
	css: "text/css; charset=utf-8",
	html: "text/html; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	svg: "image/svg+xml",
};

function files(): ReadonlyMap<string, ConsoleFile> {
	const built = bundled();
	// `index.html` names its assets without a hash; the hashed names are filled in here.
	const assets = new Map<string, string>();
	const served = new Map<string, ConsoleFile>();
	for (const { name, body } of built) {
		if (name === "index.html") continue;
		const hashed = /^(main|boot)-[a-z0-9]+\.(js|css)$/.exec(name);
		if (hashed) assets.set(`${hashed[1]}.${hashed[2]}`, `/assets/${name}`);
		served.set(`/assets/${name}`, { type: TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "application/octet-stream", body, immutable: hashed !== null });
	}
	const page = built.find(file => file.name === "index.html")?.body ?? "";
	served.set("/", { type: TYPES.html, body: page.replace(/\/assets\/((?:main|boot)\.(?:js|css))/g, (whole, key: string) => assets.get(key) ?? whole), immutable: false });
	return served;
}

let cached: ReadonlyMap<string, ConsoleFile> | undefined;

/** By URL path; `/` is the page itself. */
export function consoleFiles(): ReadonlyMap<string, ConsoleFile> {
	return (cached ??= files());
}
