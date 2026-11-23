import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ensureThemeSync, theme } from "@oh-my-pi/pi-tui/theme";
import { getBuiltinTheme, getBuiltinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { highlightCode } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import { visibleWidth } from "@oh-my-pi/pi-tui/utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createAgentSession } from "../../src/sdk";
import { AuthStorage } from "../../src/session/auth-storage";
import * as idleMemoryTrim from "../../src/session/idle-memory-trim";
import { IdleMemoryTrimmer, trimRuntimeIdleMemory } from "../../src/session/idle-memory-trim";
import { SessionManager } from "../../src/session/session-manager";
import { assertPerCallModelApproved, getPerCallModelAdvertisement } from "../../src/task/model-approval";

describe("IdleMemoryTrimmer", () => {
	it("waits until all overlapping active turns finish before trimming once", async () => {
		let trims = 0;
		const trimmer = new IdleMemoryTrimmer({
			delayMs: 25,
			onTrim: () => {
				trims++;
			},
		});

		trimmer.beginActivity();
		trimmer.beginActivity();
		trimmer.endActivity();
		expect(trimmer.activeCount).toBe(1);

		await Bun.sleep(45);
		expect(trims).toBe(0);

		trimmer.endActivity();
		expect(trimmer.activeCount).toBe(0);

		await Bun.sleep(45);
		expect(trims).toBe(1);

		// Does not repeat without new activity.
		await Bun.sleep(45);
		expect(trims).toBe(1);
	});

	it("cancels a pending trim when a new turn begins inside the quiet window", async () => {
		let trims = 0;
		const trimmer = new IdleMemoryTrimmer({
			delayMs: 150,
			onTrim: () => {
				trims++;
			},
		});

		trimmer.beginActivity();
		trimmer.endActivity();
		await Bun.sleep(15);
		trimmer.beginActivity();
		await Bun.sleep(180);
		expect(trims).toBe(0);

		trimmer.endActivity();
		await Bun.sleep(190);
		expect(trims).toBe(1);
	});

	it("clamps activeCount on unmatched endActivity calls and coalesces duplicate schedule calls", async () => {
		let trims = 0;
		const trimmer = new IdleMemoryTrimmer({
			delayMs: 25,
			onTrim: () => {
				trims++;
			},
		});

		trimmer.endActivity();
		expect(trimmer.activeCount).toBe(0);
		trimmer.schedule();
		trimmer.schedule();
		await Bun.sleep(45);
		expect(trims).toBe(1);
	});

	it("trimRuntimeIdleMemory evicts highlightCache and visibleWidthCache entries", () => {
		ensureThemeSync();
		const activeTheme = theme;
		const code = "const x: number = 42;";
		const wideText = "日本語テスト";
		// Start from a known empty state.
		trimRuntimeIdleMemory();

		const fgSpy = spyOn(activeTheme, "getFgAnsi");
		const widthSpy = spyOn(Bun, "stringWidth");
		try {
			const highlighted1 = highlightCode(code, "ts", activeTheme);
			const width1 = visibleWidth(wideText);
			const fgCallsAfterMiss = fgSpy.mock.calls.length;
			const widthCallsAfterMiss = widthSpy.mock.calls.length;
			expect(fgCallsAfterMiss).toBeGreaterThan(0);
			expect(widthCallsAfterMiss).toBe(1);

			// Second call must hit both caches without recomputing theme colors or stringWidth.
			expect(highlightCode(code, "ts", activeTheme)).toEqual(highlighted1);
			expect(visibleWidth(wideText)).toBe(width1);
			expect(fgSpy.mock.calls.length).toBe(fgCallsAfterMiss);
			expect(widthSpy.mock.calls.length).toBe(widthCallsAfterMiss);

			// Idle trim must evict both caches so the next call misses and recomputes.
			trimRuntimeIdleMemory();
			expect(highlightCode(code, "ts", activeTheme)).toEqual(highlighted1);
			expect(visibleWidth(wideText)).toBe(width1);
			expect(fgSpy.mock.calls.length).toBeGreaterThan(fgCallsAfterMiss);
			expect(widthSpy.mock.calls.length).toBe(widthCallsAfterMiss + 1);
		} finally {
			fgSpy.mockRestore();
			widthSpy.mockRestore();
		}
	});

	it("trimRuntimeIdleMemory evicts decoded bundled model cache and transparently re-decodes", () => {
		trimRuntimeIdleMemory();
		const before = getBundledModel("anthropic", "claude-opus-4-6");
		expect(before).toBeDefined();
		// Second lookup while hot returns the cached row by reference.
		expect(getBundledModel("anthropic", "claude-opus-4-6")).toBe(before);

		// Idle trim clears the provider cache so the next lookup re-decodes a fresh object.
		trimRuntimeIdleMemory();
		const after = getBundledModel("anthropic", "claude-opus-4-6");
		expect(after).toEqual(before);
		expect(after).not.toBe(before);
	});

	it("trimRuntimeIdleMemory evicts built-in themes and ModelRegistry snapshots and recomposes cleanly", async () => {
		trimRuntimeIdleMemory();
		const readSpy = spyOn(fs, "readFileSync");
		try {
			// Cold `dark`/`light` lookups must not touch `defaults.json`.
			expect(getBuiltinTheme("dark")).toBeDefined();
			expect(getBuiltinTheme("light")).toBeDefined();
			expect(readSpy).not.toHaveBeenCalled();
		} finally {
			readSpy.mockRestore();
		}

		const themesBefore = getBuiltinThemes();
		expect(getBuiltinThemes()).toBe(themesBefore);

		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
			const allBefore = registry.getAll();
			expect(allBefore.length).toBeGreaterThan(100);
			expect(registry.getAll()).toBe(allBefore);

			trimRuntimeIdleMemory();
			const themesAfter = getBuiltinThemes();
			expect(themesAfter).toEqual(themesBefore);
			expect(themesAfter).not.toBe(themesBefore);

			const allAfter = registry.getAll();
			expect(allAfter.length).toBe(allBefore.length);
			expect(allAfter).not.toBe(allBefore);
			expect(registry.find("anthropic", "claude-opus-4-6")).toBeDefined();
		} finally {
			authStorage.close();
		}
	});

	it("keeps model-approval caches valid across idle snapshot eviction without calling getAll()", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		try {
			const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
			const settings = Settings.isolated({ "modelRoles.smol": "gpt-4o-mini" });
			const model = getBundledModel("openai", "gpt-4o-mini");
			const grants = {
				settings,
				agentName: "explore",
				parentModelPattern: "openai/gpt-4o-mini",
			};

			// Warm both caches once (bare role value + approval decision).
			const adBefore = getPerCallModelAdvertisement(settings, model, registry);
			assertPerCallModelApproved(model, grants, registry);

			const versionBefore = registry.snapshotVersion;
			trimRuntimeIdleMemory();
			// Idle eviction must not bump snapshotVersion.
			expect(registry.snapshotVersion).toBe(versionBefore);

			const getAllSpy = spyOn(registry, "getAll");
			try {
				expect(getPerCallModelAdvertisement(settings, model, registry)).toEqual(adBefore);
				assertPerCallModelApproved(model, grants, registry);
				expect(getAllSpy).not.toHaveBeenCalled();
			} finally {
				getAllSpy.mockRestore();
			}

			// A distinct ModelRegistry at the same snapshotVersion must never collide
			// with the cached advertisement or approval decision of the first registry.
			const otherAuth = await AuthStorage.create(":memory:");
			try {
				const otherRegistry = new ModelRegistry(otherAuth, undefined, { ignoreLocalModelConfig: true });
				expect(otherRegistry.snapshotVersion).toBe(registry.snapshotVersion);
				expect(getPerCallModelAdvertisement(settings, model, otherRegistry).roles).toEqual([]);
				expect(() => assertPerCallModelApproved(model, grants, otherRegistry)).toThrow(
					/not an available chat model/,
				);
			} finally {
				otherAuth.close();
			}
		} finally {
			authStorage.close();
		}
	});

	it("releases the idle memory trim lease while AgentSession.waitForUser is open and re-acquires on resume", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-idle-trim-wait-${Snowflake.next()}-`));
		const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const beginSpy = spyOn(idleMemoryTrim, "beginIdleMemoryTrimActivity");
		const endSpy = spyOn(idleMemoryTrim, "endIdleMemoryTrimActivity");
		try {
			const created = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
				model: getBundledModel("openai", "gpt-4o-mini"),
				hasUI: true,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["ask"],
			});
			const dialogGate = Promise.withResolvers<void>();
			const dialogOpened = Promise.withResolvers<void>();
			const mockModel = createMockModel({
				responses: [
					{
						content: [
							{
								type: "toolCall",
								name: "ask",
								arguments: {
									html: '<form><p>Proceed?</p><label><input type="radio" name="ok" value="yes">Yes</label></form>',
								},
							},
						],
						stopReason: "toolUse",
					},
					{ content: ["done"] },
				],
			});
			created.session.agent.streamFn = mockModel.stream;
			created.setToolUIContext(
				{
					select: async () => {
						dialogOpened.resolve();
						await dialogGate.promise;
						return "Yes";
					},
					notify: () => {},
				} as never,
				true,
			);
			try {
				beginSpy.mockClear();
				endSpy.mockClear();
				const turn = created.session.prompt("run");
				await dialogOpened.promise;
				// Turn started (begin = 1), then waitForUser released the lease (end = 1).
				expect(beginSpy.mock.calls.length).toBe(1);
				expect(endSpy.mock.calls.length).toBe(1);

				dialogGate.resolve();
				await turn;
				// Dialog resumed the lease (begin = 2), then turn ended and released it (end = 2).
				expect(beginSpy.mock.calls.length).toBe(2);
				expect(endSpy.mock.calls.length).toBe(2);
			} finally {
				await created.session.dispose();
			}
		} finally {
			beginSpy.mockRestore();
			endSpy.mockRestore();
			authStorage.close();
			removeSyncWithRetries(tempDir);
		}
	});
});
