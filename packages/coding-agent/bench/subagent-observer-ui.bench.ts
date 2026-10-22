import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import {
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
} from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { AgentProgress } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { cfgDisplayPinnedAgents, cfgDisplaySubagentLivePreview } from "../src/modes/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "../src/registry/agent-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";

type Scenario = "registry" | "unchanged" | "visible" | "cost";

const options = new Map<string, string>();
for (const argument of process.argv.slice(2)) {
	const [key, value = "true"] = argument.replace(/^--/, "").split("=");
	if (key) options.set(key, value);
}
const rounds = Number(options.get("rounds") ?? 20);
const settleMs = Number(options.get("settle-ms") ?? 150);
const selected = options.get("scenario") ?? "all";
const selectedAgents = options.get("agents") === undefined ? undefined : Number(options.get("agents"));
const activeParent = options.get("active-parent") === "true";
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isFinite(settleMs) || settleMs < 140) {
	throw new Error("Use --rounds=<positive integer> and --settle-ms=<at least 140>");
}
if (!["all", "registry", "unchanged", "visible", "cost"].includes(selected)) {
	throw new Error("Use --scenario=all|registry|unchanged|visible|cost");
}

function check(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function assistant(model: Model, cost: number, index: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: `Inspected the review fixture at step ${index}.` }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: index,
	};
}

function counters() {
	return { badgeRefreshes: 0, renderRequests: 0, frames: 0, frameMs: 0, terminalWrites: 0, terminalBytes: 0 };
}

async function measure(scenario: Scenario, agents: number): Promise<void> {
	const dir = TempDir.createSync("@omp-subagent-observer-bench-");
	const sessions: AgentSession[] = [];
	let auth: AuthStorage | undefined;
	let mode: InteractiveMode | undefined;
	AgentRegistry.resetGlobalForTests();
	resetSettingsForTest();
	try {
		await Settings.init({ inMemory: true, cwd: dir.path() });
		cfgDisplayPinnedAgents.override(settings, "full");
		cfgDisplaySubagentLivePreview.override(settings, false);
		auth = await AuthStorage.create(":memory:");
		const models = new ModelRegistry(auth);
		const model = models.find("anthropic", "claude-sonnet-4-5");
		check(model !== undefined, "Expected bundled fixture model");
		const manager = SessionManager.create(dir.path(), dir.path());
		const createSession = (sessionManager: SessionManager): AgentSession => {
			const session = new AgentSession({
				agent: new Agent({ initialState: { model, tools: [], messages: [] } }),
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: models,
			});
			// The fixture measures local UI work; never open a provider connection.
			session.prewarmModelConnection = () => {};
			sessions.push(session);
			return session;
		};
		const main = createSession(manager);
		const rootFile = manager.getSessionFile();
		check(rootFile !== null, "Expected a root session path");
		const artifactRoot = rootFile.slice(0, -".jsonl".length);
		const terminal = new VirtualTerminal(120, 40);
		const composer = new Composer({ terminal });
		const bus = new EventBus();
		mode = new InteractiveMode(main, "benchmark", undefined, undefined, undefined, undefined, bus, composer);
		await mode.init({ suppressWelcomeIntro: true });
		for (let index = 0; index < 30; index++) mode.addMessageToChat(assistant(model, 0, index));
		if (activeParent) mode.ensureLoadingAnimation();
		mode.ui.requestRender();
		await Bun.sleep(250);

		let counts = counters();
		let latestIds: readonly string[] = [];
		let latestCost = 0;
		const syncBadge = mode.syncRunningSubagentBadge.bind(mode);
		mode.syncRunningSubagentBadge = options => {
			counts.badgeRefreshes++;
			return syncBadge(options);
		};
		const setRunning = mode.statusLine.setRunningSubagents.bind(mode.statusLine);
		mode.statusLine.setRunningSubagents = ids => {
			latestIds = ids;
			return setRunning(ids);
		};
		const setCost = mode.statusLine.setSubagentTreeCost.bind(mode.statusLine);
		mode.statusLine.setSubagentTreeCost = cost => {
			latestCost = cost;
			return setCost(cost);
		};
		const requestRender = mode.ui.requestRender.bind(mode.ui);
		mode.ui.requestRender = (...args) => {
			counts.renderRequests++;
			return requestRender(...args);
		};
		const renderFrame = composer.renderFrame.bind(composer);
		composer.renderFrame = viewport => {
			const start = performance.now();
			const frame = renderFrame(viewport);
			counts.frameMs += performance.now() - start;
			counts.frames++;
			return frame;
		};
		const write = terminal.write.bind(terminal);
		terminal.write = data => {
			counts.terminalWrites++;
			counts.terminalBytes += Buffer.byteLength(data);
			return write(data);
		};

		const registry = AgentRegistry.global();
		const ids = Array.from({ length: agents }, (_, index) => `Reviewer${index}`);
		const children = ids.map(() => {
			if (agents === 100) return null;
			const child = createSession(SessionManager.inMemory(dir.path()));
			const message = assistant(model, 0.1, 0);
			child.sessionManager.appendMessage(message);
			child.agent.appendMessage(message);
			return child;
		});
		const register = (index: number, status: "running" | "idle" | "parked"): void => {
			const id = ids[index]!;
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				status,
				session: children[index]!,
				sessionFile: path.join(artifactRoot, `${id}.jsonl`),
				history: {
					directCost: 0.1,
					metrics: { tokens: 150, requests: 1, tools: 0, cost: 0.1, durationMs: 0, durationKind: "span" },
				},
			});
		};
		const progress = (index: number, round: number): void => {
			const description = scenario === "visible" ? `Review change ${round} item ${index}` : `Review item ${index}`;
			const snapshot: AgentProgress = {
				index,
				id: ids[index]!,
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: description,
				description,
				recentTools: [],
				recentOutput: [],
				toolCount: round,
				requests: round,
				tokens: round * 100,
				cost: 0.1,
				durationMs: round * 100,
			};
			const payload: SubagentProgressPayload = {
				index,
				agent: "task",
				agentSource: "bundled",
				task: description,
				progress: snapshot,
				detached: true,
			};
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		};
		for (let index = 0; index < agents; index++) {
			register(index, agents === 100 ? "parked" : "running");
			if (scenario !== "registry") {
				const payload: SubagentLifecyclePayload = {
					id: ids[index]!,
					index,
					agent: "task",
					agentSource: "bundled",
					status: "started",
					description: `Review item ${index}`,
					detached: true,
				};
				bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
				progress(index, 0);
			}
		}
		await Bun.sleep(settleMs);
		counts = counters();
		let synchronousMs = 0;
		let cpuUs = 0;
		let wallMs = 0;
		let expectedCost = agents * 0.1;
		let expectedRunning = agents === 100 ? 0 : agents;
		for (let round = 1; round <= rounds; round++) {
			const start = performance.now();
			const cpuStart = process.cpuUsage();
			if (scenario === "registry") {
				const status = agents === 100 ? "parked" : round % 2 === 0 ? "running" : "idle";
				for (let index = 0; index < agents; index++) {
					if (agents === 100) register(index, status);
					else check(registry.setStatus(ids[index]!, status), "Registry status update rejected");
				}
				expectedRunning = status === "running" ? agents : 0;
			} else {
				if (scenario === "cost") {
					const message = assistant(model, 0.25, round);
					children[0]!.sessionManager.appendMessage(message);
					children[0]!.agent.appendMessage(message);
					expectedCost += 0.25;
				}
				for (let index = 0; index < agents; index++) progress(index, round);
			}
			synchronousMs += performance.now() - start;
			await Bun.sleep(settleMs);
			const cpu = process.cpuUsage(cpuStart);
			cpuUs += cpu.user + cpu.system;
			wallMs += performance.now() - start;
			check(latestIds.length === expectedRunning, `Stale roster after ${scenario} round ${round}`);
			check(mode.statusLine.subagentCount === expectedRunning, "Status line did not retain the roster");
			check(Math.abs(latestCost - expectedCost) < 1e-8, `Stale cost: ${latestCost} != ${expectedCost}`);
			if (scenario !== "registry") {
				const screen = terminal.getViewport().join("\n");
				if (scenario === "cost") {
					check(
						screen.includes(`(+${expectedCost.toFixed(2)})`),
						`Cost was updated in memory but not painted in round ${round}`,
					);
				}
				for (let index = 0; index < agents; index++) {
					const expected =
						scenario === "visible" ? `Review change ${round} item ${index}` : `Review item ${index}`;
					check(screen.includes(expected), `Missing rendered progress for ${ids[index]} in round ${round}`);
				}
			}
		}
		console.log(
			JSON.stringify({
				fixture:
					"synthetic native registry and progress events; real InteractiveMode, Composer, TUI, and Kitty terminal",
				scenario,
				parentActivity: activeParent ? "real working loader" : "idle parent",
				agents,
				rounds,
				settleMsPerRound: settleMs,
				wallMs,
				cpuMs: cpuUs / 1000,
				synchronousEventMs: synchronousMs,
				...counts,
				finalRunningIds: latestIds,
				finalCost: latestCost,
				finalHud: Bun.stripANSI(mode.subagentContainer.render(terminal.columns).join("\n")),
				finalStatus: Bun.stripANSI(mode.statusLine.render(terminal.columns).join("\n")).replaceAll(
					dir.path(),
					"<fixture-cwd>",
				),
				validatedRounds: rounds,
			}),
		);
	} finally {
		mode?.stop();
		await Promise.all(sessions.map(session => session.dispose()));
		auth?.close();
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		dir.removeSync();
	}
}

await initTheme();
for (const scenario of ["registry", "unchanged", "visible", "cost"] as const) {
	if (selected !== "all" && selected !== scenario) continue;
	for (const agents of scenario === "registry" ? [4, 8, 100] : [4, 8]) {
		if (selectedAgents !== undefined && selectedAgents !== agents) continue;
		await measure(scenario, agents);
	}
}
