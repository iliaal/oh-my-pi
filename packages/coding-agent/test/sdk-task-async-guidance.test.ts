import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { pruneToolOutputs } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { markTaskAsyncGuidance } from "@oh-my-pi/pi-coding-agent/task/async-guidance";
import { type } from "@oh-my-pi/omptype";
import type { SingleResult, TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import taskAsyncContractTemplate from "../src/prompts/tools/task-async-contract.md" with { type: "text" };
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const sessions: AgentSession[] = [];
const roots: TempDir[] = [];
const stores: ModelRegistry[] = [];
const releases: Array<() => void> = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	for (const session of sessions.splice(0)) {
		await Promise.all(session.asyncJobManager?.getAllJobs().map(job => job.promise) ?? []);
		await session.dispose();
	}
	vi.restoreAllMocks();
	for (const registry of stores.splice(0)) registry.authStorage.close();
	for (const root of roots.splice(0)) root.removeSync();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function text(message: ToolResultMessage): string {
	return message.content
		.filter(part => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

function taskResults(messages: AgentMessage[]): ToolResultMessage[] {
	return messages.filter(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "task",
	);
}

async function harness(
	options: Partial<CreateAgentSessionOptions> = {},
	mixed = false,
	taskArguments: Record<string, unknown> = {},
) {
	const root = TempDir.createSync("@pi-task-guidance-");
	roots.push(root);
	const taskFile = root.join("inspect.md");
	await Bun.write(taskFile, "Inspect");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	stores.push(modelRegistry);
	const gate = Promise.withResolvers<void>();
	releases.push(gate.resolve);
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [
			{ name: "task", description: "Task worker", systemPrompt: "Worker", source: "bundled" },
			{ name: "inline", description: "Inline worker", systemPrompt: "Worker", source: "bundled", blocking: true },
		],
		projectAgentsDir: null,
	});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		if (options.agent.name !== "inline") await gate.promise;
		return {
			index: 0,
			id: options.id ?? "worker",
			agent: "task",
			agentSource: "bundled",
			task: "Inspect",
			assignment: "Inspect",
			exitCode: 0,
			output:
				options.agent.name === "inline"
					? prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim()
					: "Finished",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		} satisfies SingleResult;
	});
	const mock = createMockModel({
		responses: [
			{
				content: ["first", "second"].map(id => ({
					type: "toolCall" as const,
					id,
					name: "task",
					arguments: mixed
						? {
								context: "Inspect independently",
								tasks: [
									{ agent: "inline", name: `${id}-inline`, taskFile, solutionSpace: "Inspect independently" },
									{ agent: "task", name: id, taskFile, solutionSpace: "Inspect independently" },
								],
							}
						: { agent: "task", name: id, taskFile, solutionSpace: "Inspect independently", ...taskArguments },
				})),
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" },
		],
	});
	const manager = SessionManager.inMemory(root.path());
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model: mock,
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: ["task", "wait"],
		...options,
	});
	sessions.push(session);
	const requests: Message[][] = [];
	session.agent.streamFn = (model, context, streamOptions) => {
		requests.push(structuredClone(context.messages));
		return mock.stream(model, context, streamOptions);
	};
	return { session, requests, manager, root, mock, taskFile };
}

describe("SDK async task guidance", () => {
	it("sends concurrent spawn guidance once while retaining both acknowledgments in the journal", async () => {
		const { session, requests, mock, taskFile } = await harness();
		await session.prompt("Delegate two independent inspections");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const sent = taskResults(requests[1]);
		expect(sent.map(result => result.toolCallId)).toEqual(["first", "second"]);
		expect(sent.map(result => text(result).includes(contract))).toEqual([true, false]);
		const stored = taskResults(session.messages);
		expect(stored.map(result => text(result).includes(contract))).toEqual([true, true]);
		const original = structuredClone(session.messages);
		const converted = await session.convertMessagesToLlm(session.messages);
		expect(await session.convertMessagesToLlm(session.messages)).toEqual(converted);
		expect(structuredClone(session.messages)).toEqual(original);
		mock.push(() => ({
			content: [
				{
					type: "toolCall",
					id: "third",
					name: "task",
					arguments: { agent: "task", name: "third", taskFile, solutionSpace: "Inspect independently" },
				},
			],
			stopReason: "toolUse",
		}));
		mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
		await session.prompt("Inspect one more file");
		expect(taskResults(requests[3]).slice(0, sent.length)).toEqual(sent);
		expect(taskResults(requests[3]).map(result => text(result).includes(contract))).toEqual([true, false, false]);
	});

	it("retains later spawn guidance when the context hook removes all earlier carriers", async () => {
		let dropEarlier = false;
		const { session, requests, mock, taskFile } = await harness({
			extensions: [
				pi => {
					pi.on("context", event => ({
						messages: dropEarlier
							? event.messages.filter(
									message =>
										message.role !== "toolResult" ||
										(message.toolCallId !== "first" && message.toolCallId !== "second"),
								)
							: event.messages,
					}));
				},
			],
		});
		await session.prompt("Delegate two independent inspections");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		expect(taskResults(session.messages).map(result => text(result).includes(contract))).toEqual([true, true]);
		dropEarlier = true;
		mock.push(() => ({
			content: [
				{
					type: "toolCall",
					id: "third",
					name: "task",
					arguments: { agent: "task", name: "third", taskFile, solutionSpace: "Inspect independently" },
				},
			],
			stopReason: "toolUse",
		}));
		mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
		await session.prompt("Inspect one more file");
		const sent = taskResults(requests[3]);
		expect(sent.map(result => result.toolCallId)).toEqual(["third"]);
		expect(text(sent[0])).toContain(contract);
	});

	it("strips only the generated suffix when inline subagent output quotes the full contract", async () => {
		const { session, requests } = await harness(
			{
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"task.batch": true,
					"todo.enabled": false,
					"todo.reminders": false,
				}),
			},
			true,
		);
		await session.prompt("Run two mixed batches");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const sent = taskResults(requests[1]);
		expect(sent.filter(result => result.isError).map(text)).toEqual([]);
		expect(sent.map(result => text(result).split(contract).length - 1)).toEqual([2, 1]);
		const original = taskResults(session.messages);
		const secondText = text(original[1]);
		const generatedStart = secondText.lastIndexOf(contract);
		expect(text(sent[1])).toBe(
			secondText.slice(0, generatedStart) + secondText.slice(generatedStart + contract.length),
		);
		expect(sent.map(result => result.toolCallId)).toEqual(["first", "second"]);
	});

	it("preserves each supported variant and leaves unmarked or changed task data intact on replay", async () => {
		const { session, requests } = await harness();
		await session.prompt("Delegate two independent inspections");
		const original = session.messages.find(message => message.role === "toolResult" && message.toolName === "task");
		if (!original || original.role !== "toolResult") throw new Error("Missing original task result");
		const results: ToolResultMessage[] = [];
		const expected: string[] = [];
		for (const ircEnabled of [false, true]) {
			for (const waitTool of [false, true]) {
				const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled, waitTool }).trim();
				for (let copy = 0; copy < 2; copy++) {
					const prefix = `Acknowledgment ${results.length}\n`;
					const marked = markTaskAsyncGuidance(
						{
							content: [{ type: "text", text: prefix + contract }],
							details: original.details as TaskToolDetails,
						},
						prefix.length,
						prefix.length + contract.length,
					);
					results.push({ ...original, ...marked, toolCallId: `variant-${results.length}` });
					expected.push(prefix + (copy === 0 ? contract : ""));
				}
			}
		}
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const details = original.details as TaskToolDetails;
		const { guidance: _guidance, ...unmarkedAsync } = details.async!;
		const unmarked = {
			...original,
			content: [{ type: "text" as const, text: contract }],
			details: { ...details, async: { ...unmarkedAsync, state: "completed" as const } },
			toolCallId: "old-completed",
		};
		const changed = {
			...original,
			toolCallId: "changed",
			content: [{ type: "text" as const, text: `Changed output\n${contract}` }],
		};
		const partialText = contract.slice(0, -20);
		const partial = {
			...original,
			...markTaskAsyncGuidance({ content: [{ type: "text", text: partialText }], details }, 0, partialText.length),
			toolCallId: "partial",
		};
		const unknownText = `${contract}\nOlder protocol`;
		const unknown = {
			...original,
			...markTaskAsyncGuidance({ content: [{ type: "text", text: unknownText }], details }, 0, unknownText.length),
			toolCallId: "unknown",
		};
		results.push(unmarked, changed, partial, unknown);
		expected.push(text(unmarked), text(changed), text(partial), text(unknown));
		const history: AgentMessage[] = [
			{
				...createAssistantMessage(""),
				stopReason: "toolUse",
				content: results.map(result => ({ type: "toolCall", name: "task", id: result.toolCallId, arguments: {} })),
			},
			...results,
		];
		const snapshot = structuredClone(history);
		session.agent.replaceMessages(history);
		await session.agent.continue();
		expect(taskResults(requests[2]).map(text)).toEqual(expected);
		expect(structuredClone(history)).toEqual(snapshot);
	});

	it("does not rewrite a custom replacement named task even when it returns a valid locator", async () => {
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const result = markTaskAsyncGuidance(
			{
				content: [{ type: "text", text: contract }],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 0,
					async: { type: "task", state: "completed", jobId: "custom" },
				},
			},
			0,
			contract.length,
		);
		const { session, requests } = await harness({
			extensions: [
				pi => {
					pi.registerTool({
						name: "task",
						label: "Custom task",
						description: "Custom task",
						parameters: type({
							agent: "string",
							name: "string",
							taskFile: "string",
							solutionSpace: "string",
						}),
						execute: async () => result,
					});
				},
			],
		});
		await session.prompt("Call the custom task twice");
		expect(taskResults(requests[1]).map(text)).toEqual([contract, contract]);
	});

	it("keeps genuine quoted guidance in a replacement result and retains the later generated carrier", async () => {
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const replacement = `Reviewer quoted this documentation:\n\n${contract}`;
		const { session, requests } = await harness({
			extensions: [
				pi => {
					pi.on("tool_result", event => {
						if (event.toolCallId === "first") return { content: [{ type: "text", text: replacement }] };
					});
				},
			],
		});
		await session.prompt("Delegate two independent inspections");
		const sent = taskResults(requests[1]);
		expect(text(sent[0])).toBe(replacement);
		expect(text(sent[1])).toContain(contract);
	});

	it.each([false, true])("replays custom Task history intact (finalizer=%s)", async finalize => {
		const settings = Settings.isolated({
			extensions: [`${import.meta.dir}/fixtures/task-guidance-wrapper.ts`],
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const options = { settings, disableExtensionDiscovery: false };
		const { session, requests, root, mock } = await harness(options, false, { finalize });
		expect(session.hasBuiltInTool("task")).toBe(false);
		await session.prompt("Delegate through the custom wrapper twice");
		const expected = structuredClone(taskResults(requests[1]));
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		expect(expected.map(result => text(result).includes(contract))).toEqual([true, true]);
		const persisted = SessionManager.create(root.path(), root.path());
		for (const message of session.messages) {
			if (message.role === "branchSummary" || message.role === "compactionSummary")
				throw new Error("Unexpected summarized fixture");
			persisted.appendMessage(structuredClone(message));
		}
		await persisted.ensureOnDisk();
		const file = persisted.getSessionFile();
		if (!file) throw new Error("Missing persisted wrapper results");
		await persisted.close();
		const reopened = await SessionManager.open(file, root.path());
		try {
			const history = reopened.buildSessionContext().messages;
			const snapshot = structuredClone(history);
			cfgExtensions.override(settings, []);
			const deadline = Date.now() + 10_000;
			while (!session.hasBuiltInTool("task") && Date.now() < deadline) await Bun.sleep(20);
			expect(session.hasBuiltInTool("task")).toBe(true);
			session.agent.replaceMessages(history);
			mock.push(() => ({ content: [{ type: "text", text: "Replayed" }], stopReason: "stop" }));
			await session.prompt("Read the earlier wrapper results");
			expect(taskResults(requests[2])).toEqual(expected);
			expect(history).toEqual(snapshot);
		} finally {
			await reopened.close();
		}
	});

	it("keeps a later carrier when the first tool result becomes an error", async () => {
		const { session, requests } = await harness({
			extensions: [
				pi => {
					pi.on("tool_result", event => {
						if (event.toolCallId === "first")
							return { content: [{ type: "text", text: "Spawn rejected" }], isError: true };
					});
				},
			],
		});
		await session.prompt("Delegate two independent inspections");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const sent = taskResults(requests[1]);
		expect(sent[0]).toMatchObject({ isError: true, content: [{ type: "text", text: "Spawn rejected" }] });
		expect(text(sent[1])).toContain(contract);
	});

	it("retains guidance after the context hook drops the earliest acknowledgment", async () => {
		const { session, requests } = await harness({
			extensions: [
				pi => {
					pi.on("context", event => ({
						messages: event.messages.filter(
							message => message.role !== "toolResult" || message.toolCallId !== "first",
						),
					}));
				},
			],
		});
		await session.prompt("Delegate two independent inspections");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		const second = taskResults(requests[1]).find(result => result.toolCallId === "second");
		if (!second) throw new Error("Missing surviving task acknowledgment");
		expect(text(second)).toContain(contract);
	});

	it("retains paired guidance on the wire when context leaves an earlier orphan", async () => {
		const { session, requests } = await harness({
			extensions: [
				pi => {
					pi.on("context", event => ({
						messages: event.messages.map(message =>
							message.role === "assistant"
								? {
										...message,
										content: message.content.filter(part => part.type !== "toolCall" || part.id !== "first"),
									}
								: message,
						),
					}));
				},
			],
		});
		await session.prompt("Delegate two independent inspections");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		expect(taskResults(session.messages).map(result => text(result).includes(contract))).toEqual([true, true]);
		const model = buildModel({
			api: "anthropic-messages",
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			baseUrl: "https://api.anthropic.com",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			maxTokens: 8192,
			contextWindow: 200_000,
			reasoning: true,
		});
		const wire = convertAnthropicMessages(requests[1], model, false);
		const results = wire.flatMap(message =>
			typeof message.content === "string" ? [] : message.content.filter(part => part.type === "tool_result"),
		);
		expect(results.map(result => result.tool_use_id)).toEqual(["second"]);
		const output = results.map(result =>
			typeof result.content === "string"
				? result.content
				: (result.content ?? [])
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join("\n"),
		);
		expect(output).toHaveLength(1);
		expect(output[0]).toContain(contract);
	});

	it.each([true, false])("retains wire guidance across Responses replay with incremental=%s", async incremental => {
		const { session, requests, mock } = await harness();
		await session.prompt("Delegate two independent inspections");
		const results = taskResults(session.messages);
		const model = buildModel({
			api: "openai-responses",
			provider: "muse-code",
			id: "muse-spark-1.3-contributor",
			name: "Muse Spark 1.3 Contributor",
			baseUrl: "https://muse.invalid/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			maxTokens: 8192,
			contextWindow: 200_000,
			reasoning: false,
		});
		const history: Message[] = results.flatMap((result, index): Message[] => {
			const id = index === 0 ? "first" : "second";
			const call = { type: "toolCall" as const, id: `call_${id}|fc_${id}`, name: "task", arguments: {} };
			return [
				{
					...createAssistantMessage(""),
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "toolUse",
					content: [call],
					providerPayload: createOpenAIResponsesHistoryPayload(
						model.provider,
						[{ type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "task", arguments: "{}" }],
						index === 0 || incremental,
					),
				},
				{ ...result, toolCallId: call.id },
			];
		});
		const original = structuredClone(history);
		session.agent.replaceMessages(history);
		mock.push(() => ({ content: [{ type: "text", text: "Replayed" }], stopReason: "stop" }));
		await session.agent.continue();
		const wire = buildResponsesInput({
			model,
			context: { messages: requests[2] },
			strictResponsesPairing: true,
			supportsImageDetailOriginal: false,
			nativeHistory: { replay: true, filterReasoning: false },
		});
		const outputs = wire.filter(item => item.type === "function_call_output");
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		expect(outputs.map(item => item.call_id)).toEqual(incremental ? ["call_first", "call_second"] : ["call_second"]);
		expect(outputs.map(item => typeof item.output === "string" && item.output.includes(contract))).toEqual(
			incremental ? [true, false] : [true],
		);
		expect(history).toEqual(original);
	});

	it("reselects the surviving carrier after persisted pruning and reopening", async () => {
		const { session, root } = await harness();
		await session.prompt("Delegate two independent inspections");
		const persisted = SessionManager.create(root.path(), root.path());
		for (const message of session.messages) {
			if (message.role === "branchSummary" || message.role === "compactionSummary")
				throw new Error("Unexpected summarized fixture");
			persisted.appendMessage(structuredClone(message));
		}
		await persisted.ensureOnDisk();
		const before = structuredClone(persisted.buildSessionContext().messages);
		const firstEntry = persisted
			.getBranch()
			.find(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "first",
			);
		if (!firstEntry) throw new Error("Missing first acknowledgment entry");
		const prune = pruneToolOutputs([firstEntry], new Tokenizer(), {
			protectTokens: 0,
			minimumSavings: 0,
			protectedTools: [],
			pruneUseless: false,
		});
		expect(prune.prunedCount).toBe(1);
		await persisted.rewriteEntries();
		const file = persisted.getSessionFile();
		if (!file) throw new Error("Missing persisted session");
		await persisted.close();
		const reopened = await SessionManager.open(file, root.path());
		try {
			const history = reopened.buildSessionContext().messages;
			const original = structuredClone(history);
			const converted = await session.convertMessagesToLlm(history);
			const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
			expect(taskResults(converted).map(result => text(result).includes(contract))).toEqual([false, true]);
			expect(await session.convertMessagesToLlm(history)).toEqual(converted);
			expect(history).toEqual(original);
			expect(
				taskResults(await session.convertMessagesToLlm(before)).map(result => text(result).includes(contract)),
			).toEqual([true, false]);
		} finally {
			await reopened.close();
		}
	});

	it("sends guidance again after compaction removes every earlier carrier", async () => {
		const { session, requests, manager, mock, taskFile } = await harness();
		await session.prompt("Delegate two independent inspections");
		const kept = manager.appendMessage({ role: "user", content: "Continue reviewing", timestamp: Date.now() });
		manager.appendCompaction("Earlier inspections are summarized.", undefined, kept, 1000);
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		mock.push(() => ({
			content: [
				{
					type: "toolCall",
					id: "after-compaction",
					name: "task",
					arguments: { agent: "task", name: "after-compaction", taskFile, solutionSpace: "Inspect independently" },
				},
			],
			stopReason: "toolUse",
		}));
		mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
		await session.prompt("Inspect another file after compaction");
		const sent = taskResults(requests[3]);
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		expect(sent.map(result => result.toolCallId)).toEqual(["after-compaction"]);
		expect(text(sent[0])).toContain(contract);
	});

	it("retains current task guidance when automatic mid-run compaction removes earlier carriers", async () => {
		const { session, requests, manager, mock, taskFile } = await harness({
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.autoContinue": true,
				"compaction.midTurnEnabled": true,
				"compaction.thresholdTokens": 100_000,
				"compaction.thresholdPercent": -1,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			}),
		});
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "Earlier inspections were delegated.",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const contract = prompt.render(taskAsyncContractTemplate, { ircEnabled: true, waitTool: true }).trim();
		await session.prompt("Delegate two independent inspections");
		expect(compact).not.toHaveBeenCalled();
		expect(text(taskResults(requests[1])[0])).toContain(contract);
		mock.push(() => ({
			content: [
				{
					type: "toolCall",
					id: "current",
					name: "task",
					arguments: { agent: "task", name: "current", taskFile, solutionSpace: "Inspect independently" },
				},
			],
			stopReason: "toolUse",
			usage: { input: 150_000, output: 10, totalTokens: 150_010 },
		}));
		mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
		await session.prompt("Delegate another inspection");
		expect(compact).toHaveBeenCalledTimes(1);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(taskResults(requests[2]).map(result => result.toolCallId)).toEqual(["first", "second"]);
		const afterCompaction = taskResults(requests[3]);
		expect(afterCompaction.map(result => result.toolCallId)).toEqual(["current"]);
		expect(JSON.stringify(requests[3])).toContain("Earlier inspections were delegated.");
		expect(text(afterCompaction[0])).toContain(contract);
	});
});
