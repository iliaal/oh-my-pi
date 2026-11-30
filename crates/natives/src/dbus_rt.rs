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
//! `atspi` also enables `zbus/async-io`, so zbus picks Tokio only when a Tokio
//! handle is current. Build and call zbus connections inside [`run`] or this
//! runtime's `block_on`.

use std::{future::Future, sync::LazyLock, time::Duration};

use tokio::runtime::{Builder, Handle, Runtime, RuntimeFlavor};

const DBUS_MAX_BLOCKING_THREADS: usize = 2;
const DBUS_BLOCKING_KEEP_ALIVE: Duration = Duration::from_secs(5);
const DBUS_SYNC_STACK_BYTES: usize = 512 * 1024;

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
///
/// Safe to invoke from non-Tokio threads as well as inside an active Tokio
/// runtime (uses `block_in_place` on multi-thread runtimes and a bounded
/// scoped helper thread on current-thread runtimes to avoid nesting panics).
fn block_on<F>(future: F) -> Result<F::Output, &'static str>
where
	F: Future + Send,
	F::Output: Send,
{
	let rt = runtime()?;
	match Handle::try_current() {
		Ok(handle) if handle.runtime_flavor() == RuntimeFlavor::MultiThread => {
			Ok(tokio::task::block_in_place(|| rt.block_on(future)))
		},
		Ok(_) => std::thread::scope(|scope| {
			let join = std::thread::Builder::new()
				.name("pi-dbus-sync".into())
				.stack_size(DBUS_SYNC_STACK_BYTES)
				.spawn_scoped(scope, move || rt.block_on(future))
				.map_err(|_| "failed to spawn D-Bus helper thread")?;
			join.join().map_err(|_| "D-Bus helper thread panicked")
		}),
		Err(_) => Ok(rt.block_on(future)),
	}
}

pub(crate) fn run<T: Send>(
	operation: impl Future<Output = zbus::Result<T>> + Send,
) -> zbus::Result<T> {
	block_on(operation)
		.map_err(|error| zbus::Error::Failure(format!("D-Bus runtime unavailable: {error}")))?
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

	#[test]
	fn dbus_block_on_succeeds_inside_tokio_runtimes() {
		let mt = Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		assert_eq!(mt.block_on(async { block_on(async { 7u32 }) }), Ok(7));

		let ct = Builder::new_current_thread().enable_all().build().unwrap();
		assert_eq!(ct.block_on(async { block_on(async { 9u32 }) }), Ok(9));
	}
}
