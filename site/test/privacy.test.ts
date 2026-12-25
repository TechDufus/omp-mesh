// The site is public. This test works by allowing: whatever it does not know fails, so that it need name nothing private itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSite } from "../build";
import { SITE_URL } from "../config";

/** `example.org` with its subdomains, the site itself, and the public places the pages name. */
const HOSTS = [
	"github.com",
	"gitlab.com",
	"bitbucket.org",
	"codeberg.org",
	"omp.sh",
	"bun.sh",
	"omp-mesh.techdufus.com",
	"localhost",
	// XML namespaces, and the font licenses.
	"www.w3.org",
	"www.sitemaps.org",
	"scripts.sil.org",
];
const PEOPLE = ["alice", "bob", "carol", "me"];
const MACHINES = ["laptop", "desk", "server"];
/** Loopback, the unspecified address and the ranges reserved for documentation. */
const IPV4 = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

/** Everything in `text` that the site may not say. `prose` also looks for host names written without a scheme. */
function violations(text: string, prose: boolean): string[] {
	// Path data in drawings is digits and dots that only look like addresses.
	const body = text.replace(/ (?:d|points)="[^"]*"/g, "");
	const hosts = Array.from(body.matchAll(/\b(?:https?|wss?|ssh|git|ftp):\/\/(?:[^\s/@"'<>`\\]*@)?([^\s/:?#"'<>`\\)\]]+)/g), match => match[1]!);
	if (prose) {
		const bare = /(?<![\w./-])((?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|cloud|ai|co|me|de|eu|ch|uk|info|biz|xyz|lan|local|internal|home|corp|intranet|arpa))(?![\w-])/g;
		hosts.push(...Array.from(body.matchAll(bare), match => match[1]!));
	}
	const found = hosts
		.map(host => host.replace(/[.,]+$/, "").toLowerCase())
		// Placeholders such as `host[:port]` are no names; addresses in digits are judged below.
		.filter(host => /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host) && !/^[\d.]+$/.test(host))
		.filter(host => !HOSTS.includes(host) && host !== "example.org" && !host.endsWith(".example.org"))
		.map(host => `host ${host}`);
	for (const [address, name, machine] of body.matchAll(/([\w-]+)@([A-Za-z][\w-]*)\.\d+/g)) {
		if (!PEOPLE.includes(name!) || !MACHINES.includes(machine!)) found.push(`address ${address}`);
	}
	for (const [ip] of body.matchAll(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g)) {
		if (!IPV4.test(ip)) found.push(`address ${ip}`);
	}
	for (const [path] of body.matchAll(/\/(?:home|Users)\/[^\s"'`<)]*/g)) found.push(`path ${path}`);
	return Array.from(new Set(found));
}

let out: string;
beforeAll(async () => {
	out = mkdtempSync(join(tmpdir(), "omp-mesh-site-test-"));
	await buildSite({ root: resolve(import.meta.dir, "../.."), out, siteUrl: SITE_URL });
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

test("nothing in the built site names a private host, person, machine, address or home directory", () => {
	const found: string[] = [];
	for (const path of new Bun.Glob("**/*.{html,md,txt,xml,json,js,css,svg}").scanSync(out)) {
		// Minified code reads like host names, so there only URLs count.
		for (const violation of violations(readFileSync(join(out, path), "utf8"), !/\.(?:js|css|svg)$/.test(path))) {
			found.push(`${path}: ${violation}`);
		}
	}
	expect(found).toEqual([]);
});

test("the privacy check sees what it is there to see", () => {
	const text = "ssh://alice@build.example.net, nas.lan, dana@laptop.1, alice@nas.2, 192.0.3.7 and /Users/alice/notes";
	expect(violations(text, true)).toEqual([
		"host build.example.net",
		"host nas.lan",
		"address dana@laptop.1",
		"address alice@nas.2",
		"address 192.0.3.7",
		"path /Users/alice/notes",
	]);
});
