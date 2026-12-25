/** Hosts that ignore case in paths and serve public repositories to anyone; the only ones the plugin ever asks. */
export const PUBLIC_HOSTS: Record<string, true> = { "github.com": true, "gitlab.com": true, "bitbucket.org": true, "codeberg.org": true };

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const OWNER = /^[A-Za-z0-9_~][A-Za-z0-9._~-]*$/;
/** Of a group or repository below an owner: it may begin with a dot, as GitHub's `.github`, but lead nowhere as `..` does. */
const NAME = /^(?!\.\.?$)[A-Za-z0-9._~][A-Za-z0-9._~-]*$/;
const SCHEMES: Record<string, true> = { "http:": true, "https:": true, "ssh:": true, "git:": true, "git+ssh:": true, "ssh+git:": true };
/** Second names of the same server, for networks that block the ssh port. */
const SSH_ALIAS: Record<string, string> = {
	"ssh.github.com": "github.com",
	"altssh.gitlab.com": "gitlab.com",
	"altssh.bitbucket.org": "bitbucket.org",
};

/**
 * A repository by what names it, whatever the transport: `host/owner/repo`, or more segments for nested groups.
 * Undefined for a local path and for anything that does not clearly name a host, an owner and a repository.
 */
export function repoOf(remote: string): string | undefined {
	const text = remote.trim();
	let host: string;
	let path: string;
	if (text.includes("://")) {
		let url: URL;
		try {
			url = new URL(text);
		} catch {
			return undefined;
		}
		if (SCHEMES[url.protocol] !== true) return undefined;
		// An ssh port belongs to the transport; a web port tells two servers apart.
		host = url.protocol.startsWith("http") ? url.host : url.hostname;
		path = url.pathname;
	} else {
		const scp = /^(?:[^@/:\s]+@)?([^@/:\s]{2,}):(?!\/\/)(\S+)$/.exec(text);
		if (!scp) return undefined;
		[, host, path] = scp;
	}
	host = host.toLowerCase().replace(/\.$/, "");
	if (Object.hasOwn(SSH_ALIAS, host)) host = SSH_ALIAS[host];
	return parseRepo(`${host}/${path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")}`);
}

/** `text` when it is a repository in the form {@link repoOf} returns, with a known host's path in lower case. */
export function parseRepo(text: string): string | undefined {
	const [host = "", ...path] = text.split("/");
	if (!HOST.test(host) || path.length < 2 || path.length > 8 || !path.every((part, at) => (at === 0 ? OWNER : NAME).test(part))) return undefined;
	// Azure's paths start with a version, so their first segment is no owner: `v3` would cover every organization.
	if (host.endsWith("dev.azure.com") || host.endsWith("visualstudio.com")) return undefined;
	return PUBLIC_HOSTS[host] === true ? text.toLowerCase() : text;
}

/** Who a repository belongs to: `github.com/acme`. */
export function ownerOf(repo: string): string {
	return repo.split("/", 2).join("/");
}
