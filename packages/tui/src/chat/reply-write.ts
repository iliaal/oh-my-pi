/**
 * Replies: text the agent sends to a scheme whose writes are `reply`-scoped (`out://`)
 * is its mid-turn message to the user, drawn as assistant prose so it can answer
 * without ending its turn.
 * - A `write` call to a reply URL draws as {@link ReplyWriteComponent}, streaming as the
 *   call's arguments arrive, instead of a tool card.
 * - Text a tool's commands write there (`printf … > out://` in bash) arrives in the
 *   tool's result `details.replies` ({@link toolResultReplies}); transcripts draw each
 *   one as a prose block after the call ({@link replyDisplayMessage}).
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ImageBudget } from "../components/image";
import { AssistantMessageComponent } from "./assistant-message";
import { isReplyWrite, replyDisplayMessage, toolResultReplies } from "./reply-write-helpers";
import type { ToolExecutionHandle, ToolResultFrame } from "./tool-execution";

export { isReplyWrite, replyDisplayMessage, toolResultReplies };

/** Display options of a reply block; the rest of its presentation follows the assistant prose defaults. */
export interface ReplyWriteOptions {
	/** Repaint request for figures and images that finish loading after a render. */
	readonly requestRender?: () => void;
	readonly imageBudget?: ImageBudget;
	/** Resolved local destinations of Markdown links, as for assistant text. */
	readonly linkTargets?: ReadonlyMap<string, string>;
}

/**
 * A reply write ({@link isReplyWrite}) drawn as assistant prose. The call's lifecycle arrives
 * through {@link ToolExecutionHandle}: streamed args grow the text, final args settle it, and
 * the result seals the block, a failure showing its error under the text. It is a reply, not
 * tool activity, so hiding tool activity leaves it on screen.
 */
export class ReplyWriteComponent extends AssistantMessageComponent implements ToolExecutionHandle {
	#text = "";
	#argsComplete = false;

	constructor(options: ReplyWriteOptions = {}) {
		super(undefined, false, options.requestRender, [], options.imageBudget, true, options.linkTargets);
	}

	updateArgs(args: unknown): void {
		const text = isRecord(args) && typeof args.content === "string" ? args.content : "";
		if (text === this.#text || this.isTranscriptBlockFinalized()) return;
		this.#text = text;
		this.#draw();
	}

	setArgsComplete(): void {
		if (this.#argsComplete || this.isTranscriptBlockFinalized()) return;
		this.#argsComplete = true;
		this.#draw();
	}

	setExecutionStarted(): void {}

	updateResult(result: ToolResultFrame, isPartial = false): void {
		if (isPartial || this.isTranscriptBlockFinalized()) return;
		this.#argsComplete = true;
		const error = result.isError
			? result.content
					.filter(block => block.type === "text")
					.map(block => block.text ?? "")
					.join("\n")
			: undefined;
		this.updateContent(replyDisplayMessage(this.#text, error));
		this.markTranscriptBlockFinalized();
	}

	parkAsBackground(): void {}

	seal(): void {
		this.markTranscriptBlockFinalized();
	}

	#draw(): void {
		this.updateContent(replyDisplayMessage(this.#text), { transient: !this.#argsComplete });
	}
}
