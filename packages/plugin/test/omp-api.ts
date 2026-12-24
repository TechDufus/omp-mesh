/** Stands for omp towards the plugin. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

/** omp's schema builder: every call on it gives it back. */
const anySchema: object = new Proxy(() => {}, { get: () => anySchema, apply: () => anySchema });

/** omp's API as far as a conversation needs it to be bound; `change` replaces parts of it or adds some. */
export const ompApi = (change: object = {}): ExtensionAPI => ({ appendEntry: () => {}, registerTool: () => {}, zod: anySchema, ...change }) as unknown as ExtensionAPI;
