//! Shared single-worker Tokio runtime for synchronous Linux D-Bus calls.
//!
//! `zbus::blocking::Connection` calls `zbus::utils::block_on`, which in
//! `zbus` 5.x with the `tokio` feature enabled constructs a process-global
//! `Builder::new_multi_thread()` runtime without calling `.worker_threads(1)`,
//! spawning one permanent `tokio-rt-worker` thread (and glibc arena) per
//! logical CPU on the very first `PowerAssertion::start()` or desktop D-Bus
//! query. Driving async `zbus::Connection` and `ashpd` calls through this
//! shared 1-worker runtime keeps D-Bus background I/O tasks alive across calls
//! while capping the pool to a single worker thread.

use std::{future::Future, sync::LazyLock, time::Duration};

use tokio::runtime::{Builder, Runtime};

const DBUS_MAX_BLOCKING_THREADS: usize = 2;
const DBUS_BLOCKING_KEEP_ALIVE: Duration = Duration::from_secs(5);

static DBUS_RUNTIME: LazyLock<Result<Runtime, String>> = LazyLock::new(|| {
	Builder::new_multi_thread()
		.worker_threads(1)
		.max_blocking_threads(DBUS_MAX_BLOCKING_THREADS)
		.thread_keep_alive(DBUS_BLOCKING_KEEP_ALIVE)
		.thread_name("pi-dbus-worker")
		.enable_all()
		.build()
		.map_err(|err| err.to_string())
});

/// Borrow the shared single-worker D-Bus Tokio runtime.
pub(crate) fn runtime() -> Result<&'static Runtime, &'static str> {
	DBUS_RUNTIME.as_ref().map_err(String::as_str)
}

/// Drive a D-Bus future to completion on the shared single-worker runtime.
pub(crate) fn block_on<F: Future>(future: F) -> Result<F::Output, &'static str> {
	runtime().map(|rt| rt.block_on(future))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn dbus_runtime_uses_single_worker() {
		let rt = runtime().expect("shared D-Bus runtime should initialize");
		assert_eq!(rt.metrics().num_workers(), 1);
		let value = block_on(async { 42u32 }).expect("block_on should execute future");
		assert_eq!(value, 42);
	}
}
