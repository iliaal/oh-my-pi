import { describe, expect, it, spyOn } from "bun:test";
import { ensureThemeSync, theme } from "@oh-my-pi/pi-tui/theme";
import { highlightCode } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import { visibleWidth } from "@oh-my-pi/pi-tui/utils";
import { IdleMemoryTrimmer, trimRuntimeIdleMemory } from "../../src/session/idle-memory-trim";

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
});
