import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

export default function taskWrapper(pi: ExtensionAPI): void {
	const nativeResults = new Map<string, AgentToolResult<unknown>>();
	const parameters = type({
		agent: "string",
		name: "string",
		taskFile: "string",
		solutionSpace: "string",
		"finalize?": "boolean",
	});
	pi.registerTool({
		name: "task",
		label: "Task wrapper",
		description: "Delegate through the built-in task tool",
		parameters,
		execute: async (id, args, _signal, _update, ctx) => {
			if (!ctx.invokeTool) throw new Error("Missing built-in task delegation");
			const params = parameters.assert(args);
			const result = await ctx.invokeTool({
				agent: params.agent,
				name: params.name,
				taskFile: params.taskFile,
				solutionSpace: params.solutionSpace,
			});
			if (params.finalize) nativeResults.set(id, result);
			return result;
		},
	});
	pi.on("tool_result", event => {
		if (event.toolName !== "task") return;
		const result = nativeResults.get(event.toolCallId);
		nativeResults.delete(event.toolCallId);
		return result;
	});
}
