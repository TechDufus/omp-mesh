/** Which version of the plugin runs in this omp, and which one its next start loads. */
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { getPluginsNodeModules } from "@oh-my-pi/pi-utils";
import { version } from "../package.json";

export const RUNNING = version;

/** What a person does to have the newest version at once. */
export const UPDATE = "omp plugin marketplace update omp-mesh, then omp plugin upgrade omp-mesh@omp-mesh, then /restart";

const INSTALLED = join(getPluginsNodeModules(), "omp-mesh");
/**
 * Whether omp loaded this copy from there. One that belongs to a project, or a file of its own, is updated elsewhere. omp
 * keeps one folder for each version, so a project's copy of the same version cannot be told apart.
 */
const FROM_THERE = (() => {
	try {
		return realpathSync(INSTALLED) === realpathSync(import.meta.dir);
	} catch {
		return false;
	}
})();

/** The version that is installed, where that is not the one that runs: omp loads a plugin only when it starts. */
export function waitingVersion(): string | undefined {
	if (!FROM_THERE) return undefined;
	try {
		const installed: { version?: unknown } = JSON.parse(readFileSync(join(INSTALLED, "package.json"), "utf8"));
		return typeof installed.version === "string" && installed.version !== RUNNING ? installed.version : undefined;
	} catch {
		// Uninstalled, or being replaced just now.
		return undefined;
	}
}

/** For `/mesh`. */
export function versionText(): string {
	const waiting = waitingVersion();
	return `omp-mesh ${RUNNING}${waiting ? ` runs here, and ${waiting} is installed: /restart loads it` : ""}.`;
}
