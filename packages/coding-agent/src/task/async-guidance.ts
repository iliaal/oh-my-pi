import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { isMalformedToolCallName, responsesCallComponent } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { prompt } from "@oh-my-pi/pi-utils";
import taskAsyncContractTemplate from "../prompts/tools/task-async-contract.md" with { type: "text" };

/** Render the exact guidance variant shared by task acknowledgments and outbound matching. */
export function renderTaskAsyncContract(ircEnabled: boolean, waitTool: boolean): string {
	return prompt.render(taskAsyncContractTemplate, { ircEnabled, waitTool }).trim();
}

const contracts = new Set(
	[false, true].flatMap(ircEnabled => [false, true].map(waitTool => renderTaskAsyncContract(ircEnabled, waitTool))),
);

function textHash(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/**
 * Mark the generated guidance's [start, end) UTF-16 range in content[0].
 * Bind the locator to the complete finalized text block; later text changes invalidate it.
 */
export function markTaskAsyncGuidance(
	result: AgentToolResult<TaskToolDetails>,
	start: number,
	end: number,
): AgentToolResult<TaskToolDetails> {
	const part = result.content[0];
	if (!result.details?.async || part?.type !== "text") return result;
	return {
		...result,
		details: {
			...result.details,
			async: { ...result.details.async, guidance: { start, end, textHash: textHash(part.text) } },
		},
	};
}

function hasStableToolResultHistory(messages: Message[]): boolean {
	const ids = new Set<string>();
	const pending = new Map<string, string>();
	for (const message of messages) {
		if (message.role === "toolResult") {
			if (pending.get(message.toolCallId) !== message.toolName) return false;
			pending.delete(message.toolCallId);
			continue;
		}
		if (pending.size > 0) return false;
		if (message.role !== "assistant") continue;
		if (message.providerPayload?.type === "openaiResponsesHistory" && message.providerPayload.dt !== true)
			return false;
		const calls = message.content.filter(part => part.type === "toolCall");
		if (calls.length > 0 && message.stopReason !== "toolUse" && message.stopReason !== "stop") return false;
		for (const call of calls) {
			const key = responsesCallComponent(call.id);
			if (!call.id.trim() || ids.has(key) || isMalformedToolCallName(call.name)) return false;
			ids.add(key);
			pending.set(call.id, call.name);
		}
	}
	return pending.size === 0;
}

/**
 * Only producer-marked, unchanged text blocks can donate or lose generated guidance.
 * Preserve all guidance when pair repair or a full native snapshot can change which results survive.
 */
export function deduplicateTaskAsyncGuidance(messages: Message[]): Message[] {
	if (!hasStableToolResultHistory(messages)) return messages;
	const seen = new Set<string>();
	return messages.map(message => {
		if (message.role !== "toolResult" || message.toolName !== "task") return message;
		const details = message.details as TaskToolDetails | undefined;
		const async = details?.async;
		const locator = async?.guidance;
		const part = message.content[0];
		if (async?.type !== "task" || !locator || part?.type !== "text") return message;
		const { start, end } = locator;
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < 0 ||
			end <= start ||
			end > part.text.length
		)
			return message;
		const contract = part.text.slice(start, end);
		if (!contracts.has(contract) || locator.textHash !== textHash(part.text)) return message;
		if (!seen.has(contract)) {
			seen.add(contract);
			return message;
		}
		const { guidance: _guidance, ...remainingAsync } = async;
		return {
			...message,
			content: [{ ...part, text: part.text.slice(0, start) + part.text.slice(end) }, ...message.content.slice(1)],
			details: { ...details, async: remainingAsync },
		};
	});
}
