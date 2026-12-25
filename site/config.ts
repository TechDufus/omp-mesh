/** Public origin of the site, used for canonical, Open Graph, sitemap and Markdown URLs unless `--site-url` says otherwise. */
export const SITE_URL = "https://omp-mesh.techdufus.com";

export const REPO_URL = "https://github.com/TechDufus/omp-mesh";
export const BLOB_URL = `${REPO_URL}/blob/main/`;
export const TREE_URL = `${REPO_URL}/tree/main/`;
export const EDIT_URL = `${REPO_URL}/edit/main/`;

/** localStorage key of the theme preference, "system" | "light" | "dark". */
export const STORAGE_THEME = "omp-mesh:theme";

export const DOCS_INDEX_URL = "docs/";

function pageName(source: string): string {
	const match = /^(?:site\/)?docs\/([^/]+)\.md$/.exec(source);
	if (!match?.[1]) throw new Error(`site: ${source} is not a page source`);
	return match[1];
}

/** `site/docs/relay.md` → `docs/relay/` */
export function pageUrl(source: string): string {
	return `${DOCS_INDEX_URL}${pageName(source)}/`;
}

/** `site/docs/relay.md` → `docs/relay.md`, the page's Markdown on the site. */
export function markdownUrl(source: string): string {
	return `${DOCS_INDEX_URL}${pageName(source)}.md`;
}

/** The relative path from a page back to the site root: "" → "./", "docs/api/" → "../../". */
export function rootPrefix(url: string): string {
	const depth = url.split("/").length - 1;
	return depth === 0 ? "./" : "../".repeat(depth);
}
