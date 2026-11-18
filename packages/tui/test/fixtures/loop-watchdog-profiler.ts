import { LoopWatchdog } from "@oh-my-pi/pi-tui/loop-watchdog";
import { logger } from "@oh-my-pi/pi-utils";

function blockLoopInSamplerProbe(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 1_000; i++) acc += Math.sqrt(i + (acc % 7));
	}
	return acc;
}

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
process.stdout.write(JSON.stringify(reports));
