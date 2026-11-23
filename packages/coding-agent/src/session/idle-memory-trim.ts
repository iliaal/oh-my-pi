import { clearCatalogIdleCaches } from "@oh-my-pi/pi-catalog/idle-cache";
import { clearBuiltinThemesIdleCache } from "@oh-my-pi/pi-tui/theme/loader";
import { clearHighlightCache } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import { clearVisibleWidthCache } from "@oh-my-pi/pi-tui/utils";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils";
import { releaseIdleModelRegistrySnapshots } from "../config/model-registry";

/**
 * Quiet delay after the last active session turn settles before asking JSC to
 * reclaim unused heap capacity and idle JIT code.
 */
export const IDLE_MEMORY_TRIM_DELAY_MS = 3_000;

export interface IdleMemoryTrimmerOptions {
	/** Delay after active turns drop to zero before trimming. */
	readonly delayMs?: number;
	/** Callback invoked once the quiet window elapses with zero active turns. */
	readonly onTrim?: () => void;
}

/**
 * Release bounded render and catalog caches, then synchronously collect dead
 * allocations before asking Bun/JSC to shed unused heap capacity and idle JIT
 * code. Runs only after the idle quiet window with zero active turns.
 */
export function trimRuntimeIdleMemory(): void {
	clearHighlightCache();
	clearVisibleWidthCache();
	clearBuiltinThemesIdleCache();
	releaseIdleModelRegistrySnapshots();
	clearCatalogIdleCaches();
	if (typeof Bun === "undefined") return;
	if (typeof Bun.gc === "function") Bun.gc(true);
	if (typeof Bun.shrink === "function") Bun.shrink();
}

/**
 * Realm-wide debounced idle memory trimmer shared across concurrent sessions
 * (main session plus any in-thread subagents).
 *
 * Activity is ref-counted so a subagent finishing while its parent or sibling
 * turns are still running never arms a trim. Once the last active turn settles,
 * a single `unref()`'d timer waits for the quiet window and trims once.
 */
export class IdleMemoryTrimmer {
	readonly #delayMs: number;
	readonly #onTrim: () => void;
	#activeCount = 0;
	#timer: NodeJS.Timeout | undefined;

	constructor(options: IdleMemoryTrimmerOptions = {}) {
		this.#delayMs = options.delayMs ?? IDLE_MEMORY_TRIM_DELAY_MS;
		this.#onTrim = options.onTrim ?? trimRuntimeIdleMemory;
	}

	get activeCount(): number {
		return this.#activeCount;
	}

	/** Mark one turn active and cancel any pending idle trim. */
	beginActivity(): void {
		this.#activeCount++;
		this.#cancelTimer();
	}

	/** Mark one turn settled; arm the idle trim once all active turns finish. */
	endActivity(): void {
		if (this.#activeCount > 0) this.#activeCount--;
		if (this.#activeCount === 0) this.schedule();
	}

	/** Arm a quiet-window trim if no turn is active and no timer is already pending. */
	schedule(): void {
		if (this.#activeCount !== 0 || this.#timer !== undefined) return;
		const timer = setTimeout(() => {
			if (this.#timer !== timer) return;
			this.#timer = undefined;
			if (this.#activeCount !== 0) return;
			this.#onTrim();
		}, this.#delayMs);
		timer.unref?.();
		this.#timer = timer;
	}

	/** Cancel any pending trim timer without changing the active count. */
	cancel(): void {
		this.#cancelTimer();
	}

	#cancelTimer(): void {
		if (this.#timer === undefined) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}

const defaultTrimmer = new IdleMemoryTrimmer();

export function beginIdleMemoryTrimActivity(): void {
	if (isBunTestRuntime()) return;
	defaultTrimmer.beginActivity();
}

export function endIdleMemoryTrimActivity(): void {
	if (isBunTestRuntime()) return;
	defaultTrimmer.endActivity();
}

export function scheduleIdleMemoryTrim(): void {
	if (isBunTestRuntime()) return;
	defaultTrimmer.schedule();
}
