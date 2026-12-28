/**
 * Version, commit and install layout of this relay binary. `packages/relay/build.ts` stamps the first four constants
 * with `--define`; running directly from source with `bun` falls back to `package.json`.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { InstallMode } from "@omp-mesh/api";
import pkg from "../package.json";

declare const OMP_MESH_RELAY_VERSION: string | undefined;
declare const OMP_MESH_RELAY_REVISION: string | undefined;
declare const OMP_MESH_RELAY_TARGET: string | undefined;
declare const OMP_MESH_RELAY_PACKAGED: boolean | undefined;

export const BUILD_VERSION: string = typeof OMP_MESH_RELAY_VERSION === "string" && OMP_MESH_RELAY_VERSION !== "" ? OMP_MESH_RELAY_VERSION : pkg.version;
export const BUILD_REVISION: string | undefined = typeof OMP_MESH_RELAY_REVISION === "string" && OMP_MESH_RELAY_REVISION !== "" ? OMP_MESH_RELAY_REVISION : undefined;
export const BUILD_TARGET: string = typeof OMP_MESH_RELAY_TARGET === "string" && OMP_MESH_RELAY_TARGET !== "" ? OMP_MESH_RELAY_TARGET : `${process.platform}-${process.arch}`;
export const IS_COMPILED_RELEASE: boolean = typeof OMP_MESH_RELAY_PACKAGED === "boolean" ? OMP_MESH_RELAY_PACKAGED : false;

export function formatVersion(version = BUILD_VERSION, revision = BUILD_REVISION): string {
	return revision ? `${version} (${revision})` : version;
}

/** How this process is installed, which decides whether an operator updates it in place or by replacing a container. */
export function detectInstallMode(compiled = IS_COMPILED_RELEASE, execPath = process.execPath): InstallMode {
	if (existsSync("/.dockerenv") || existsSync("/run/.containerenv") || Boolean(process.env.KUBERNETES_SERVICE_HOST)) return "container";
	if (!compiled) return "source";
	try {
		accessSync(execPath, constants.W_OK);
		accessSync(dirname(execPath), constants.W_OK);
		return "writable";
	} catch {
		return "readonly";
	}
}
