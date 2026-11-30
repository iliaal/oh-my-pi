import { describe, expect, it, vi } from "bun:test";
import { MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import {
	createKernelSessionRegistry,
	type KernelSession,
	type KernelSessionRegistry,
} from "../../src/eval/kernel-session-registry";
import { rejectionWithin } from "../helpers/rejection";
import { collected } from "../helpers/gc";
import { gateShutdown } from "../helpers/kernel-shutdown-gate";
import { waitFor } from "../helpers/wait-for";

interface TestOptions {
	sessionId?: string;
	kernelOwnerId?: string;
	interpreter?: string;
	reset?: boolean;
	signal?: AbortSignal;
	deadlineMs?: number;
	kernelIdleShutdownMs?: number;
	claimKernelRestartNotice?: () => string | undefined;
}

interface TestResult {
	cancelled: boolean;
	value: string;
}

class TestCancelledError extends Error {
	constructor(readonly timedOut: boolean) {
		super(timedOut ? "timed out" : "cancelled");
		this.name = "TestCancelledError";
	}
}

class FakeKernel {
	alive = true;
	shutdowns = 0;

	constructor(readonly index: number) {}

	isAlive(): boolean {
		return this.alive;
	}

	async shutdown(): Promise<{ confirmed: boolean }> {
		this.alive = false;
		this.shutdowns += 1;
		return { confirmed: true };
	}
}

type ExecuteFakeKernel = (kernel: FakeKernel, code: string, options: TestOptions) => Promise<TestResult>;
type StartFakeKernel = (kernel: FakeKernel, options: TestOptions) => Promise<void>;

type FakeRegistry = KernelSessionRegistry<FakeKernel, TestOptions, TestResult, KernelSession<FakeKernel>>;

function createFakeRegistry(
	executeWithKernel: ExecuteFakeKernel,
	onStartKernel?: StartFakeKernel,
	canShutdownIdle?: (session: KernelSession<FakeKernel>) => Promise<boolean>,
) {
	const kernels: FakeKernel[] = [];
	const registry = createKernelSessionRegistry<FakeKernel, TestOptions, TestResult, KernelSession<FakeKernel>>({
		languageLabel: "Test",
		cancelledErrorClass: TestCancelledError,
		buildSessionKey: sessionId => sessionId,
		createSession: session => session,
		startKernel: async (_cwd, options) => {
			const kernel = new FakeKernel(kernels.length);
			kernels.push(kernel);
			await onStartKernel?.(kernel, options);
			return kernel;
		},
		executeWithKernel,
		canShutdownIdle,
	});
	const run = (code: string, options: TestOptions) => registry.executeOnSession(code, "/tmp", options);
	return { kernels, registry, run };
}

/** Kernels in `deadAtStart` start dead; starting each kernel in `gated` blocks until its gate is released. */
function gatedRegistry(executeWithKernel: ExecuteFakeKernel, deadAtStart = [0], gated = [1]) {
	const gates = new Map(
		gated.map(index => [index, { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }]),
	);
	const startOptions: TestOptions[] = [];
	const fake = createFakeRegistry(executeWithKernel, async (kernel, options) => {
		startOptions[kernel.index] = options;
		if (deadAtStart.includes(kernel.index)) kernel.alive = false;
		const gate = gates.get(kernel.index);
		if (!gate) return;
		gate.started.resolve();
		await gate.release.promise;
	});
	const gate = (index = gated[0]!) => gates.get(index)!;
	return {
		...fake,
		startOptions,
		started: (index?: number) => gate(index).started.promise,
		release: (index?: number) => gate(index).release.resolve(),
		async [Symbol.asyncDispose]() {
			for (const { release } of gates.values()) release.resolve();
			await fake.registry.disposeAll();
		},
	};
}

const echo: ExecuteFakeKernel = async (_kernel, code) => ({ cancelled: false, value: code });

async function expectCancelled(execution: Promise<unknown>, timedOut = false): Promise<void> {
	await expect(execution).rejects.toBeInstanceOf(TestCancelledError);
	await expect(execution).rejects.toMatchObject({ timedOut });
}

/** Whether `promise` settles before the event loop's next turn. */
async function settlesThisTurn(promise: Promise<unknown>): Promise<boolean> {
	const nextTurn = Promise.withResolvers<void>();
	setImmediate(nextTurn.resolve);
	return Promise.race([promise.then(() => true), nextTurn.promise.then(() => false)]);
}

/** Kept out of the test body so no strong local binding outlives the capture. */
function weakRefToPresentSession(registry: FakeRegistry, options: TestOptions): WeakRef<object> {
	const session = registry.getPresentSession("/tmp", options);
	if (!session) throw new Error("no present session to observe");
	return new WeakRef(session);
}

describe("kernel session recovery", () => {
	it("preserves partial output without replaying side effects and recovers on the next call", async () => {
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "new cell completed" };
				kernel.alive = false;
				return { cancelled: true, value: "partial output before death" };
			},
			[],
			[],
		);
		expect(await fake.run("first effect", { sessionId: "recovery" })).toEqual({
			cancelled: true,
			value: "partial output before death",
		});
		expect(fake.kernels).toHaveLength(1);
		expect(await fake.run("next effect", { sessionId: "recovery" })).toEqual({
			cancelled: false,
			value: "new cell completed",
		});
		expect(effects).toEqual(["first effect", "next effect"]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("coalesces concurrent recovery before dispatch to a dead kernel", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const first = fake.run("first", { sessionId: "concurrent" });
		await fake.started();
		const second = fake.run("second", { sessionId: "concurrent" });
		fake.release();
		expect(await Promise.all([first, second])).toEqual([
			{ cancelled: false, value: "first" },
			{ cancelled: false, value: "second" },
		]);
		expect(executions.sort()).toEqual(["first", "second"]);
		expect(fake.kernels).toHaveLength(2);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not replay a stale execution after a newer call replaces its dead kernel", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (code !== "old") return { cancelled: false, value: "new result" };
				kernel.alive = false;
				started.resolve();
				await release.promise;
				return { cancelled: true, value: "old partial output" };
			},
			[],
			[],
		);
		const old = fake.run("old", { sessionId: "stale" });
		await started.promise;
		expect(await fake.run("new", { sessionId: "stale" })).toEqual({ cancelled: false, value: "new result" });
		release.resolve();
		expect(await old).toEqual({ cancelled: true, value: "old partial output" });
		expect(effects).toEqual(["old", "new"]);
	});

	it("keeps a shared replacement alive when its initiating caller aborts", async () => {
		const controller = new AbortController();
		const executions: Array<{ code: string; kernel: number }> = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push({ code, kernel: kernel.index });
			return { cancelled: false, value: `recovered ${code}` };
		});
		const first = fake.run("first", {
			sessionId: "independent-recovery",
			signal: controller.signal,
			deadlineMs: Date.now() + 60_000,
		});
		await fake.started();
		const second = fake.run("second", { sessionId: "independent-recovery" });
		await Promise.resolve();
		controller.abort(new Error("cancelled by caller"));

		await expectCancelled(first);
		// The replacement is shared, so it must not inherit the initiating caller's signal or deadline.
		expect(fake.startOptions[1]?.signal).toBeUndefined();
		expect(fake.startOptions[1]?.deadlineMs).toBeUndefined();

		fake.release();
		expect(await second).toEqual({ cancelled: false, value: "recovered second" });
		expect(executions).toEqual([{ code: "second", kernel: 1 }]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not dispatch a cell when the caller aborts during replacement", async () => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(async kernel => {
			executions.push(kernel.index);
			return { cancelled: true, value: "cancelled" };
		});
		const execution = fake.run("code", { sessionId: "abort-during-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("cancelled by caller"));
		fake.release();

		await expectCancelled(execution);
		expect(executions).toEqual([]);
		expect(fake.kernels).toHaveLength(2);
	});

	it.each([
		{ name: "the caller aborted", abort: true, deadlineMs: undefined },
		{ name: "its deadline passed", abort: false, deadlineMs: Date.now() - 1 },
	])("preserves a dead-kernel cancellation without retrying when $name", async ({ abort, deadlineMs }) => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(
			async kernel => {
				executions.push(kernel.index);
				kernel.alive = false;
				if (abort) controller.abort(new Error("cancelled by caller"));
				return { cancelled: true, value: "partial output" };
			},
			[],
			[],
		);
		expect(await fake.run("code", { sessionId: "no-retry", signal: controller.signal, deadlineMs })).toEqual({
			cancelled: true,
			value: "partial output",
		});
		expect(executions).toEqual([0]);
		expect(fake.kernels).toHaveLength(1);
	});

	it("times out while acquiring a replacement without dispatching the cell", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const execution = fake.run("expired", { sessionId: "deadline", deadlineMs: Date.now() + 200 });
		await fake.started();
		await expectCancelled(execution, true);
		expect(executions).toEqual([]);
		fake.release();
		expect(await fake.run("next", { sessionId: "deadline" })).toEqual({ cancelled: false, value: "next" });
		expect(executions).toEqual(["next"]);
	});

	it("surfaces uncertain completion after an exception without replaying effects", async () => {
		const effects: string[] = [];
		const failure = new Error("transport closed");
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "recovered" };
				kernel.alive = false;
				throw failure;
			},
			[],
			[],
		);
		await expect(fake.run("first", { sessionId: "throw" })).rejects.toMatchObject({
			cause: failure,
			message: expect.stringContaining("completion is uncertain"),
		});
		expect(await fake.run("next", { sessionId: "throw" })).toEqual({ cancelled: false, value: "recovered" });
		expect(effects).toEqual(["first", "next"]);
	});

	it("keeps disposeAll pending until an in-flight replacement shuts down", async () => {
		const controller = new AbortController();
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }));
		const execution = fake.run("code", { sessionId: "dispose-all-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("caller left"));
		await expectCancelled(execution);

		const disposal = fake.registry.disposeAll();
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);

		fake.release();
		await disposal;
		expect(fake.kernels[1]?.shutdowns).toBe(1);
		expect(fake.kernels[1]?.alive).toBe(false);
	});

	it("keeps last-owner disposal pending for its replacement without awaiting another owner", async () => {
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }), [0, 2], [1, 3]);
		for (const [owner, replacement] of [
			["target", 1],
			["unrelated", 3],
		] as const) {
			const controller = new AbortController();
			const execution = fake.run(owner, {
				sessionId: `${owner}-session`,
				kernelOwnerId: `${owner}-owner`,
				signal: controller.signal,
			});
			await fake.started(replacement);
			controller.abort(new Error(`${owner} caller left`));
			await expectCancelled(execution);
		}

		const disposal = fake.registry.disposeByOwner("target-owner");
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);
		fake.release(1);
		expect(await settlesThisTurn(disposal)).toBe(true);
		expect(fake.kernels[1]).toMatchObject({ shutdowns: 1, alive: false });
		expect(fake.kernels[3]).toMatchObject({ shutdowns: 0, alive: true });
	});
});

describe("kernel restart notice claim", () => {
	/** A cell in `failBeforeStart` throws before claiming (as a failing prelude does); one in `failAfterStart` claims, then throws. */
	function claimingRegistry(options?: {
		unconfirmedShutdown?: boolean;
		failBeforeStart?: string[];
		failAfterStart?: string[];
	}) {
		const fake = createFakeRegistry(
			async (_kernel, code, runOptions) => {
				if (options?.failBeforeStart?.includes(code)) throw new Error(`${code}: prelude failed`);
				const restarted = runOptions.claimKernelRestartNotice?.() !== undefined;
				if (options?.failAfterStart?.includes(code)) throw new Error(`${code}: failed after start`);
				return { cancelled: false, value: restarted ? "notice" : "none" };
			},
			async kernel => {
				if (!options?.unconfirmedShutdown) return;
				kernel.shutdown = async () => {
					kernel.alive = false;
					kernel.shutdowns += 1;
					return { confirmed: false };
				};
			},
		);
		return {
			...fake,
			cell: async (code: string, extra?: Partial<TestOptions>): Promise<string> =>
				(await fake.run(code, { sessionId: "claimed", ...extra })).value,
			async [Symbol.asyncDispose]() {
				for (const kernel of fake.kernels) kernel.shutdown = FakeKernel.prototype.shutdown;
				await fake.registry.disposeAll();
			},
		};
	}

	it("gives the notice to the first cell on a replacement for a kernel that died between cells, once", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		expect(await fake.cell("second")).toBe("none");
		fake.kernels[0]!.alive = false;
		expect(await fake.cell("after death")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
		expect(fake.kernels).toHaveLength(2);
	});

	it("leaves the notice for the next cell when a cell fails before it starts", async () => {
		await using fake = claimingRegistry({ failBeforeStart: ["prelude"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("prelude")).rejects.toThrow("prelude failed");
		expect(await fake.cell("next")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
	});

	it("does not hand the notice back when the cell that claimed it throws after it starts", async () => {
		await using fake = claimingRegistry({ failAfterStart: ["throws"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("throws")).rejects.toThrow("failed after start");
		expect(await fake.cell("next")).toBe("none");
	});

	it.each([false, true])(
		"gives the notice when a session is recreated after disposeByOwner (unconfirmed shutdown: %p)",
		async unconfirmedShutdown => {
			await using fake = claimingRegistry({ unconfirmedShutdown });
			const owned = { kernelOwnerId: "owner" };
			expect(await fake.cell("first", owned)).toBe("none");
			await fake.registry.disposeByOwner("owner");
			expect(fake.kernels[0]?.alive).toBe(false);
			expect(await fake.cell("after disposal", owned)).toBe("notice");
			expect(await fake.cell("after notice", owned)).toBe("none");
			expect(fake.kernels).toHaveLength(2);
		},
	);

	it("gives no notice after disposeAll or an explicit reset", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		await fake.registry.disposeAll();
		expect(await fake.cell("after disposeAll")).toBe("none");
		expect(await fake.cell("reset", { reset: true })).toBe("none");
		expect(fake.kernels).toHaveLength(3);
	});
});

describe("idle kernel shutdown", () => {
	const IDLE_MS = 20;
	// Under the 5s test timeout, so a missed wait fails with its message.
	const WAIT_MS = 2_000;

	function idleRegistry(
		canShutdownIdle?: (session: KernelSession<FakeKernel>) => Promise<boolean>,
		onStartKernel?: StartFakeKernel,
	) {
		const ran: Array<{ code: string; kernel: number; restarted: boolean }> = [];
		const gates = new Map<string, Promise<void>>();
		const { kernels, registry } = createFakeRegistry(
			async (kernel, code, runOptions) => {
				await gates.get(code);
				const restarted = runOptions.claimKernelRestartNotice?.() !== undefined;
				ran.push({ code, kernel: kernel.index, restarted });
				return { cancelled: false, value: code };
			},
			onStartKernel,
			canShutdownIdle,
		);
		const cell = (code: string) =>
			registry.executeOnSession(code, "/tmp", { sessionId: "idle", kernelIdleShutdownMs: IDLE_MS });
		return { kernels, registry, ran, gates, cell };
	}

	it("shuts an idle kernel down and gives the next cell a fresh kernel with the restart notice", async () => {
		const { kernels, registry, ran, cell } = idleRegistry();
		try {
			await cell("setup");
			await waitFor(() => kernels[0]?.alive === false, "kernel 0 was not shut down", WAIT_MS);
			await cell("after idle");
			expect(ran).toEqual([
				{ code: "setup", kernel: 0, restarted: false },
				{ code: "after idle", kernel: 1, restarted: true },
			]);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps the kernel while a cell runs past the idle window or a hold is open", async () => {
		const { kernels, registry, gates, cell } = idleRegistry();
		const slow = Promise.withResolvers<void>();
		gates.set("slow", slow.promise);
		try {
			const running = cell("slow");
			await Bun.sleep(IDLE_MS * 4);
			expect(kernels[0]?.alive).toBe(true);
			slow.resolve();
			await running;
			const release = await registry.holdSession("/tmp", { sessionId: "idle" });
			await Bun.sleep(IDLE_MS * 4);
			expect(kernels[0]?.alive).toBe(true);
			release();
			await waitFor(() => kernels[0]?.alive === false, "kernel 0 was not shut down", WAIT_MS);
		} finally {
			slow.resolve();
			await registry.disposeAll();
		}
	});

	it("makes a cell that arrives during the idle shutdown wait for it instead of running on the dying kernel", async () => {
		const { kernels, registry, ran, cell } = idleRegistry();
		let finishShutdown = (): void => {};
		try {
			await cell("setup");
			const shutdown = gateShutdown(kernels[0]!);
			finishShutdown = shutdown.finish;
			await shutdown.started;
			const late = cell("late");
			await Bun.sleep(IDLE_MS);
			expect(ran.map(entry => entry.code)).toEqual(["setup"]);
			finishShutdown();
			await late;
			expect(ran.at(-1)).toEqual({ code: "late", kernel: 1, restarted: true });
		} finally {
			finishShutdown();
			await registry.disposeAll();
		}
	});

	it("lets a caller stop waiting for an idle shutdown without cancelling it", async () => {
		const { kernels, registry, ran, cell } = idleRegistry();
		let finishShutdown = (): void => {};
		try {
			await cell("setup");
			const first = kernels[0]!;
			const shutdown = gateShutdown(first);
			finishShutdown = shutdown.finish;
			await shutdown.started;
			const controller = new AbortController();
			const aborted = registry.executeOnSession("aborted", "/tmp", {
				sessionId: "idle",
				kernelIdleShutdownMs: IDLE_MS,
				signal: controller.signal,
			});
			controller.abort();
			const expired = registry.executeOnSession("expired", "/tmp", {
				sessionId: "idle",
				kernelIdleShutdownMs: IDLE_MS,
				deadlineMs: Date.now() + IDLE_MS,
			});
			const abortError = await rejectionWithin(aborted, 500);
			expect(abortError).toBeInstanceOf(TestCancelledError);
			expect(abortError).toHaveProperty("timedOut", false);
			const deadlineError = await rejectionWithin(expired, 500);
			expect(deadlineError).toBeInstanceOf(TestCancelledError);
			expect(deadlineError).toHaveProperty("timedOut", true);
			expect(first.shutdowns).toBe(0);
			finishShutdown();
			await waitFor(() => first.shutdowns === 1, "the idle shutdown did not finish", WAIT_MS);
			await cell("after");
			expect(ran).toEqual([
				{ code: "setup", kernel: 0, restarted: false },
				{ code: "after", kernel: 1, restarted: true },
			]);
		} finally {
			finishShutdown();
			await registry.disposeAll();
		}
	});

	it("lets a hold stop waiting for an idle shutdown without leaving the session busy", async () => {
		const { kernels, registry, cell } = idleRegistry();
		let finishShutdown = (): void => {};
		try {
			await cell("setup");
			const first = kernels[0]!;
			const shutdown = gateShutdown(first);
			finishShutdown = shutdown.finish;
			await shutdown.started;
			const controller = new AbortController();
			const hold = registry.holdSession("/tmp", { sessionId: "idle", signal: controller.signal });
			controller.abort();
			const holdError = await rejectionWithin(hold, 500);
			expect(holdError).toBeInstanceOf(TestCancelledError);
			expect(holdError).toHaveProperty("timedOut", false);
			finishShutdown();
			await waitFor(() => first.shutdowns === 1, "the idle shutdown did not finish", WAIT_MS);
			await cell("after");
			await waitFor(() => kernels[1]?.alive === false, "kernel 1 was not shut down", WAIT_MS);
		} finally {
			finishShutdown();
			await registry.disposeAll();
		}
	});

	it("lets callers stop waiting for a kernel reset without cancelling it", async () => {
		const { kernels, registry, ran, cell } = idleRegistry();
		let finishShutdown = (): void => {};
		try {
			await cell("setup");
			const first = kernels[0]!;
			const shutdown = gateShutdown(first);
			finishShutdown = shutdown.finish;
			const resetController = new AbortController();
			const resetting = registry.executeOnSession("reset", "/tmp", {
				sessionId: "idle",
				kernelIdleShutdownMs: IDLE_MS,
				reset: true,
				signal: resetController.signal,
			});
			await shutdown.started;
			const waitingController = new AbortController();
			const waiting = registry.executeOnSession("waiting", "/tmp", {
				sessionId: "idle",
				kernelIdleShutdownMs: IDLE_MS,
				signal: waitingController.signal,
			});
			resetController.abort();
			waitingController.abort();
			expect(await rejectionWithin(resetting, 500)).toBeInstanceOf(TestCancelledError);
			expect(await rejectionWithin(waiting, 500)).toBeInstanceOf(TestCancelledError);
			expect(first.shutdowns).toBe(0);
			finishShutdown();
			await waitFor(() => first.shutdowns === 1, "the idle shutdown did not finish", WAIT_MS);
			await cell("after");
			expect(ran.map(entry => [entry.code, entry.kernel])).toEqual([
				["setup", 0],
				["after", 1],
			]);
		} finally {
			finishShutdown();
			await registry.disposeAll();
		}
	});

	it("arms the idle timer for a replacement kernel that starts after its only caller stopped waiting", async () => {
		const startGate = Promise.withResolvers<void>();
		const { kernels, registry, ran, cell } = idleRegistry(undefined, async kernel => {
			if (kernel.index === 1) await startGate.promise;
		});
		try {
			await cell("setup");
			kernels[0]!.alive = false;
			const controller = new AbortController();
			const aborted = registry.executeOnSession("aborted", "/tmp", {
				sessionId: "idle",
				kernelIdleShutdownMs: IDLE_MS,
				signal: controller.signal,
			});
			await waitFor(() => kernels.length === 2, "the replacement kernel did not start", WAIT_MS);
			controller.abort();
			expect(await rejectionWithin(aborted, 500)).toBeInstanceOf(TestCancelledError);
			startGate.resolve();
			await waitFor(() => kernels[1]?.alive === false, "kernel 1 was not shut down", WAIT_MS);
			expect(kernels[1]?.shutdowns).toBe(1);
			expect(ran.map(entry => entry.code)).toEqual(["setup"]);
		} finally {
			startGate.resolve();
			await registry.disposeAll();
		}
	});

	it("retries an idle shutdown that left the kernel running after another idle window", async () => {
		const { kernels, registry, cell } = idleRegistry();
		try {
			await cell("setup");
			const first = kernels[0]!;
			let attempts = 0;
			first.shutdown = async () => {
				attempts += 1;
				if (attempts === 1) throw new Error("kill failed");
				first.alive = false;
				first.shutdowns += 1;
				return { confirmed: true };
			};
			await waitFor(() => first.alive === false, "first kernel was not shut down", WAIT_MS);
			expect(attempts).toBe(2);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps a vetoed kernel and retries after another idle window", async () => {
		let vetoes = 0;
		const { kernels, registry, cell } = idleRegistry(async () => {
			vetoes += 1;
			return vetoes > 1;
		});
		try {
			await cell("setup");
			await waitFor(() => vetoes === 1, "the idle probe did not run", WAIT_MS);
			expect(kernels[0]?.alive).toBe(true);
			await waitFor(() => kernels[0]?.alive === false, "kernel 0 was not shut down", WAIT_MS);
			expect(vetoes).toBe(2);
		} finally {
			await registry.disposeAll();
		}
	});

	it("discards an idle-shutdown approval when a cell ran while the probe was pending", async () => {
		const firstProbe = Promise.withResolvers<boolean>();
		let probes = 0;
		const { kernels, registry, ran, cell } = idleRegistry(() => {
			probes += 1;
			return probes === 1 ? firstProbe.promise : Promise.resolve(true);
		});
		try {
			await cell("setup");
			await waitFor(() => probes === 1, "the idle probe did not run", WAIT_MS);
			await cell("during probe");
			firstProbe.resolve(true);
			await Bun.sleep(0);
			expect(kernels[0]?.alive).toBe(true);
			// Only the idle timer the second cell re-armed may reap, after its own full window.
			await waitFor(() => kernels[0]?.alive === false, "kernel 0 was not shut down", WAIT_MS);
			expect(probes).toBe(2);
			expect(ran.map(entry => entry.kernel)).toEqual([0, 0]);
		} finally {
			firstProbe.resolve(false);
			await registry.disposeAll();
		}
	});

	it("releases an owner-disposed session without waiting for its idle timer", async () => {
		const { registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		const options: TestOptions = { sessionId: "owned", kernelOwnerId: "owner", kernelIdleShutdownMs: 60_000 };
		try {
			await registry.executeOnSession("setup", "/tmp", options);
			const sessionRef = weakRefToPresentSession(registry, options);
			await registry.disposeByOwner("owner");
			// Conservative GC roots can pin the startup record for a few seconds; the bound only has to
			// stay well under the 60s idle timer that would otherwise keep the session reachable.
			expect(await collected(sessionRef, 15_000, { intervalMs: 50 })).toBe(true);
		} finally {
			await registry.disposeAll();
		}
	}, 20_000);

	it("reaps the kernel a queued caller starts after the owner whose kernel was being reaped is disposed", async () => {
		const { kernels, registry, ran } = idleRegistry();
		const run = (code: string, kernelOwnerId: string) =>
			registry.executeOnSession(code, "/tmp", { sessionId: "idle", kernelOwnerId, kernelIdleShutdownMs: IDLE_MS });
		let finishShutdown = (): void => {};
		try {
			await run("a", "owner-a");
			const shutdown = gateShutdown(kernels[0]!);
			finishShutdown = shutdown.finish;
			await shutdown.started;
			const queued = run("b", "owner-b");
			const disposed = registry.disposeByOwner("owner-a");
			finishShutdown();
			await Promise.all([queued, disposed]);
			expect(ran.map(entry => [entry.code, entry.kernel])).toEqual([
				["a", 0],
				["b", 1],
			]);
			await waitFor(() => kernels[1]?.alive === false, "kernel 1 was not shut down", WAIT_MS);
		} finally {
			finishShutdown();
			await registry.disposeAll();
		}
	});

	it("keeps a kernel through an idle window longer than the native timer limit", async () => {
		const idleMs = 30 * 24 * 60 * 60 * 1000;
		vi.useFakeTimers();
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		try {
			await registry.executeOnSession("setup", "/tmp", { sessionId: "long", kernelIdleShutdownMs: idleMs });
			vi.advanceTimersByTime(MAX_TIMER_DELAY_MS + 1_000);
			expect(kernels[0]?.alive).toBe(true);
			vi.advanceTimersByTime(idleMs - MAX_TIMER_DELAY_MS - 2_000);
			expect(kernels[0]?.alive).toBe(true);
			vi.advanceTimersByTime(2_000);
			expect(kernels[0]?.alive).toBe(false);
		} finally {
			vi.useRealTimers();
			await registry.disposeAll();
		}
	});
});
