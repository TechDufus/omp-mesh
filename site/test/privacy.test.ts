// The site is public. This test works by allowing: a host, address, owner or path that it does not know fails, so that it
// need name nothing private itself. It cannot see a name that stands alone as a word, nor anything inside a picture.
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
/** Whose repositories the pages may name on the public hosts: the project itself, omp, the makers of the fonts, and invented ones. */
const OWNERS = ["techdufus", "can1357", "vercel", "jetbrains", "acme", "carol", "other"];
const PEOPLE = ["alice", "bob", "carol", "me"];
/** Names before an `@` that are no account: of git's own login, of the plugin in its catalog, and words that stand for one. */
const NO_ACCOUNT = ["git", "omp-mesh", "user", "member", "anyone"];
const MACHINES = ["laptop", "desk", "server"];
/** Loopback, the unspecified address and the ranges reserved for documentation. */
const IPV4 = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

/** Everything in `text` that the site may not say. `prose` also looks for host names written without a scheme. */
function violations(text: string, prose: boolean): string[] {
	// Path data in drawings is digits and dots that only look like addresses. A quoted address in HTML ends at its quote.
	const body = text
		.replace(/ (?:d|points)="[^"]*"/g, "")
		.replace(/&(?:quot|#34|#x22|#39|#x27);/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">");
	const hosts = Array.from(body.matchAll(/\b(?:https?|wss?|ssh|git|ftp):\/\/(?:[^\s/@"'<>`\\]*@)?([^\s/:?#"'<>`\\)\]]+)/gi), match => match[1]!);
	if (prose) {
		const bare = /(?<![\w./-])((?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|cloud|ai|co|me|de|eu|ch|uk|info|biz|xyz|tech|work|site|sh|so|lan|local|internal|home|corp|intranet|arpa))(?![\w-])/gi;
		hosts.push(...Array.from(body.matchAll(bare), match => match[1]!));
	}
	const found = hosts
		.map(host => host.replace(/[.,;]+$/, "").toLowerCase())
		// `host[:port]`, `…` and `${name}` stand for a host; addresses in digits are judged below.
		.filter(host => !/^(?:host|<|\[|…|\$|\{)/.test(host) && !/^[\d.]+$/.test(host) && host !== "")
		.filter(host => !HOSTS.includes(host) && host !== "example.org" && !host.endsWith(".example.org"))
		.map(host => `host ${host}`);
	for (const [, host, owner] of body.matchAll(/(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)[/:]([\w.-]+)\/[\w.-]+/gi)) {
		if (!OWNERS.includes(owner!.toLowerCase())) found.push(`owner ${host}/${owner}`);
	}
	// `alice@web-app`, a person on a project, or an account on a machine; conversations have a number and come next.
	for (const [account, user] of body.matchAll(/(?<![\w./-])([a-z_][\w-]*)@(?:[a-z0-9_-]+\.)*[a-z][a-z0-9_-]*(?![\w.-]*\w)/gi)) {
		if (!PEOPLE.includes(user!.toLowerCase()) && !NO_ACCOUNT.includes(user!)) found.push(`account ${account}`);
	}
	for (const [address, name, machine] of body.matchAll(/([\w-]+)@([A-Za-z][\w-]*)\.\d+/g)) {
		if (!PEOPLE.includes(name!) || !MACHINES.includes(machine!)) found.push(`address ${address}`);
	}
	for (const [ip] of body.matchAll(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\.?\d)/g)) {
		if (!IPV4.test(ip)) found.push(`address ${ip}`);
	}
	for (const [ip] of body.matchAll(/(?<![\w:])(?:f[cd][0-9a-f]{2}|fe80|2[0-9a-f]{3}):[0-9a-f:]*:[0-9a-f]+/gi)) {
		if (!/^2001:db8:/i.test(ip)) found.push(`address ${ip}`);
	}
	for (const [path] of body.matchAll(/(?:\/(?:home|Users|root)\/|[A-Z]:\\Users\\)[^\s"'`<)]*/g)) found.push(`path ${path}`);
	for (const [code] of body.matchAll(/ompm\d:[\w-]{12,}/g)) found.push(`join code ${code.slice(0, 8)}…`);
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
	const text = "ssh://alice@build.example.net, nas.lan, dana@laptop.1, alice@nas.2, `/Users/alice/notes` `C:\\Users\\alice` 192.0.3.7.";
	expect(violations(text, true).sort()).toEqual([
		"address 192.0.3.7",
		"address alice@nas.2",
		"address dana@laptop.1",
		"host build.example.net",
		"host nas.lan",
		"path /Users/alice/notes",
		"path C:\\Users\\alice",
	]);
	for (const [hidden, seen] of [
		["see Build.Example.Net for it", "host build.example.net"],
		["the wiki is at team.work and", "host team.work"],
		["<code>&quot;https://inner_box/x&quot;</code>", "host inner_box"],
		["run it as root@inner", "account root@inner"],
		["https://github.com/somebody/secret", "owner github.com/somebody"],
		["git@github.com:somebody/secret.git", "owner github.com/somebody"],
		["it listens on fd12:3456::1 there", "address fd12:3456::1"],
		["/root/notes", "path /root/notes"],
		["ompm1:AAAABBBBCCCCDDDD@wss://mesh.example.org", "join code ompm1:AA…"],
	] as const) {
		expect(violations(hidden, true)).toContain(seen);
	}
});

test("what the landing page tells to type is in the documentation, where it was run", () => {
	const documentation = Array.from(new Bun.Glob("docs/*.md").scanSync(out), path => readFileSync(join(out, path), "utf8").replaceAll("\\\n", " ").replace(/\s+/g, " ")).join("\n");
	const commands = Array.from(readFileSync(join(out, "index.html"), "utf8").matchAll(/data-copy-text="((?:omp|omp-mesh-relay|\/mesh) [^"]*)"/g), match => match[1]!.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">"));
	expect(commands.length).toBeGreaterThan(2);
	for (const command of commands) expect(documentation).toContain(command);
});
