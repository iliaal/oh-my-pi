import { resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import type { AssistantMessage, Model } from "../types";
import { isReasoningSourceSignature, parseReasoningDetailsSignature } from "../utils/reasoning-source";
import { completionsSendsOwnThinking, isSameModelTurn } from "./transform-messages";

/** Transports whose outputs carry Gemini-verifiable signatures (Factory's own outputs are stamped google-generative-ai). */
const GOOGLE_APIS: Record<string, true> = {
	"google-generative-ai": true,
	"google-vertex": true,
	"google-gemini-cli": true,
};

/** Whether Factory serves `model` on this Gemini generate wire rather than through an inner Anthropic or OpenAI model. */
export function isFactoryDroidGeminiWire(model: Pick<Model, "id" | "requestModelId">): boolean {
	return resolveFactoryDroidPolicy(model)?.wire === "google-generate";
}

/**
 * Whether {@link adoptFactoryReplay} may keep `turn`'s opaque reasoning payload
 * (thinking and call signatures): only a Google-origin turn's survive.
 */
export function keepsFactoryGeminiReasoning(turn: Pick<AssistantMessage, "api">): boolean {
	return GOOGLE_APIS[turn.api] === true;
}

export function ollamaChatDropsOwnThinking(
	model: { api?: string; compat?: Model["compat"] } | null | undefined,
): boolean {
	if (model?.api !== "ollama-chat") return false;
	const compat = model.compat;
	// Cached model rows without compat predate this guard; strip for safe replay.
	if (!compat || !("stripThinkingHistory" in compat)) return true;
	return compat.stripThinkingHistory ?? true;
}

export function isLiteLLMThinkingSignature(signature: string | undefined): signature is string {
	return !!signature && !isReasoningSourceSignature(signature) && !parseReasoningDetailsSignature(signature);
}

/**
 * Whether every chat-completions request to `model` drops the thinking text of
 * its own prior turns: neither the base compat nor its `whenThinking` view
 * sends it. Blocks with a raw LiteLLM signature ({@link isLiteLLMThinkingSignature})
 * still replay in `thinking_blocks`.
 */
export function completionsDropsOwnThinking(
	model: { api?: string; reasoning?: boolean; compat?: Model["compat"] } | null | undefined,
): boolean {
	if (model?.api !== "openai-completions" || !model.compat) return false;
	const compat = model.compat as ResolvedOpenAICompat;
	// A row without a resolved replay flag can't tell; counting the thinking never undercounts.
	if (!("replayReasoningContent" in compat)) return false;
	return (
		!completionsSendsOwnThinking(model, compat) &&
		(compat.whenThinking === undefined || !completionsSendsOwnThinking(model, compat.whenThinking))
	);
}

/**
 * Replay the latest opaque state with the whole turn's summary, but only
 * to the exact model that issued it and never from errored/aborted turns.
 */
export function getReasoningOpaqueReplay(
	turn: AssistantMessage,
	model: Pick<Model, "api" | "provider" | "id"> | undefined,
	enabled: boolean,
): { opaque: string; text: string } | undefined {
	if (
		!enabled ||
		!model ||
		turn.stopReason === "error" ||
		turn.stopReason === "aborted" ||
		!isSameModelTurn(turn, model)
	) {
		return undefined;
	}
	let opaque: string | undefined;
	let text = "";
	for (const block of turn.content) {
		if (block.type !== "thinking") continue;
		const signature = block.thinkingSignature;
		const stored = parseReasoningDetailsSignature(signature);
		if (stored?.reasoningOpaque) opaque = stored.reasoningOpaque;
		if (signature === "reasoning_text" || stored?.field === "reasoning_text") text += block.thinking;
	}
	return opaque === undefined ? undefined : { opaque, text };
}
