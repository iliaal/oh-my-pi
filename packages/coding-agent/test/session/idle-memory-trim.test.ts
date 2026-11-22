import { describe, expect, it } from "bun:test";
import { IdleMemoryTrimmer } from "../../src/session/idle-memory-trim";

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
});
