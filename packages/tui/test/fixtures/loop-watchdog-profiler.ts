import { samplingProfilerStackTraces } from "bun:jsc";
import { LoopWatchdog } from "@oh-my-pi/pi-tui/diag/loop-watchdog";
import { logger } from "@oh-my-pi/pi-utils";

function blockLoopInSamplerProbe(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 1_000; i++) acc += Math.sqrt(i + (acc % 7));
	}
	return acc;
}

function collectBlockReports(): Array<Record<string, unknown> | undefined> {
	const reports: Array<Record<string, unknown> | undefined> = [];
	logger.setLogForwarder({
		emit(event) {
			if (event.level === "warn" && event.message === "ui.loop-blocked") reports.push(event.context);
		},
		flush() {},
	});

	let scheduled: (() => void) | undefined;
	const watchdog = new LoopWatchdog({
		intervalMs: 50,
		thresholdMs: 50,
		schedule(callback) {
			scheduled = callback;
			return {};
		},
	});
	try {
		watchdog.start();
		blockLoopInSamplerProbe(400);
		scheduled?.();
	} finally {
		watchdog.stop();
		logger.setLogForwarder(undefined);
	}
	return reports;
}

function recordsWhileBlocking(): boolean {
	// Bound the probe when the profiler fails to record.
	for (let i = 0; i < 100; i++) {
		blockLoopInSamplerProbe(10);
		if (samplingProfilerStackTraces().traces.length > 0) return true;
	}
	return false;
}

function collectLifecycleSamples() {
	const schedule = () => ({});
	const first = new LoopWatchdog({ schedule });
	const second = new LoopWatchdog({ schedule });
	first.start();
	second.start();
	first.stop();
	const recordsWhileSecondRuns = recordsWhileBlocking();
	second.stop();
	blockLoopInSamplerProbe(50);
	const samplesAfterLastStop = samplingProfilerStackTraces().traces.length;
	first.start();
	const recordsAfterRestart = recordsWhileBlocking();
	first.stop();
	return { recordsWhileSecondRuns, samplesAfterLastStop, recordsAfterRestart };
}

const result = process.argv[2] === "--lifecycle" ? collectLifecycleSamples() : collectBlockReports();
process.stdout.write(JSON.stringify(result));
