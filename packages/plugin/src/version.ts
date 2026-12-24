/** Which version of the plugin runs in this omp, and which one its next start loads. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPluginsNodeModules } from "@oh-my-pi/pi-utils";
import { version } from "../package.json";

export const RUNNING = version;

/** What a person does to have the newest version at once. */
export const UPDATE = "omp plugin marketplace update omp-mesh, then omp plugin upgrade omp-mesh@omp-mesh, then /restart";

/** The version that is installed, where that is not the one that runs: omp loads a plugin only when it starts. */
export function waitingVersion(): string | undefined {
	try {
		const installed: { version?: unknown } = JSON.parse(readFileSync(join(getPluginsNodeModules(), "omp-mesh/package.json"), "utf8"));
		return typeof installed.version === "string" && installed.version !== RUNNING ? installed.version : undefined;
	} catch {
		// Loaded from a file, or being replaced just now.
		return undefined;
	}
}
