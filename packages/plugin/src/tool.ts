/** The `mesh` tool: what the agent tells the person's other agents that it is going to work on. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Mesh } from "./mesh";
import { MAIN_CLAIMS, MESH_TOOL } from "./wording";
import { MAX_CLAIM_PATHS } from "./work";

export function registerTool(pi: ExtensionAPI, mesh: Mesh): void {
	const z = pi.zod;
	pi.registerTool({
		name: "mesh",
		label: "Mesh",
		description: MESH_TOOL,
		// Otherwise the model has to search for it before it knows that it is there.
		loadMode: "essential",
		// It changes nothing on this machine and reaches only the person's own agents.
		approval: "read",
		parameters: z.object({
			op: z.enum(["claim", "release"]),
			issue: z.number().int().min(1).max(1_000_000_000).optional().describe("number of an issue in the repository you work in, or in that of the paths"),
			paths: z.array(z.string().min(1).max(1000)).max(MAX_CLAIM_PATHS).optional().describe("files or folders, relative to the working directory or absolute"),
		}),
		async execute(_id, { op, issue, paths = [] }: { op: "claim" | "release"; issue?: number; paths?: string[] }, _signal, _onUpdate, ctx) {
			const text = ctx.agent.kind !== "main" ? MAIN_CLAIMS : await mesh[op](issue, paths, ctx.cwd);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
}
