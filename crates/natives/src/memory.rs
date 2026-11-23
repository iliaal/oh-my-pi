//! Return freed native heap pages to the OS once native work goes quiet.
//!
//! glibc gives each thread that allocates under contention its own arena (up
//! to eight per core), and an arena keeps the pages its frees leave behind.
//! Native work fans out across libuv, Tokio's blocking pool, and Rayon, so a
//! long session accumulates dozens of arenas holding memory nothing owns any
//! more: on a 32-core host, 80 rounds of reads, edits, and grep left 349 MiB
//! anonymous RSS, of which `malloc_trim(0)` returned 193 MiB in 16 ms. Capping
//! arenas instead slows that work 13-51%, and only takes effect from the
//! environment before the process starts.
//!
//! Every compute-bound native job holds a [`NativeWork`] guard: the
//! [`crate::task`] blocking paths and the edit preview pass. When the last one
//! drops, a dedicated thread waits for [`QUIET_PERIOD`] without new work and
//! then trims once. It sleeps on a condition variable in between, so an idle
//! process does nothing, and a trim never runs while counted jobs are using
//! the arenas it locks. Long-lived I/O jobs (PTY sessions, overlay mounts) are
//! not counted, since holding a guard for a whole shell command would block
//! trimming for its duration; a trim overlapping them only costs brief arena
//! lock contention. Synchronous exports on the JS thread are not counted
//! either; the next trim covers their arena too.
//!
//! Memory can also be freed after its job's guard dropped, possibly after the
//! trim that guard scheduled: a result converted or dropped on the JS thread,
//! an external `Buffer` collected by the JS GC, or edit session buffers
//! released on close. Each of those calls [`released`], which counts as
//! finished work, so the freed pages are trimmed in turn.

/// Marks one blocking native job as running for the idle trimmer.
#[must_use = "work counts as running only while the guard is alive"]
pub struct NativeWork(());

/// Count a blocking native job as running until the guard drops.
#[inline]
#[cfg_attr(
	not(all(target_os = "linux", target_env = "gnu")),
	expect(clippy::missing_const_for_fn, reason = "only the glibc build calls into the allocator")
)]
pub fn native_work() -> NativeWork {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	allocator::begin();
	NativeWork(())
}

impl Drop for NativeWork {
	#[inline]
	fn drop(&mut self) {
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		allocator::end();
	}
}

static MONOTONIC_EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Monotonic milliseconds since process start (`>= 1` so `0` unambiguously
/// means "empty / never used"). Used by per-cache idle TTLs on every warm hit
/// without taking locks or waking the trimmer thread.
#[inline]
pub(crate) fn now_ms() -> u64 {
	let elapsed = MONOTONIC_EPOCH
		.get_or_init(std::time::Instant::now)
		.elapsed()
		.as_millis();
	u64::try_from(elapsed).unwrap_or(u64::MAX).saturating_add(1)
}

/// Report a cold native cache load (`None -> Some`) so the trimmer schedules a
/// per-cache TTL check once the cache goes quiet, without immediately forcing
/// a 5s allocator trim on warm-only synchronous calls.
#[inline]
#[cfg_attr(
	not(all(target_os = "linux", target_env = "gnu")),
	expect(clippy::missing_const_for_fn, reason = "only the glibc build wakes the trimmer")
)]
pub(crate) fn cache_loaded() {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	allocator::cache_loaded();
}

/// Report memory freed outside a running job, so the trimmer returns its pages
/// after the next quiet period.
#[inline]
#[cfg_attr(
	not(all(target_os = "linux", target_env = "gnu")),
	expect(clippy::missing_const_for_fn, reason = "only the glibc build calls into the allocator")
)]
pub fn released() {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	allocator::settled();
}

/// Owns a job result until it leaves Rust, then reports it [`released`].
///
/// Whichever way the result goes — converted for JavaScript, unwrapped for a
/// conversion that follows immediately, or dropped on an abort or error path —
/// the trimmer schedules another trim. `Settled<()>` marks a result handed off
/// elsewhere, such as through a threadsafe function call.
pub struct Settled<T>(Option<T>);

impl<T> Settled<T> {
	pub const fn new(value: T) -> Self {
		Self(Some(value))
	}

	/// Take the result for a conversion that follows immediately, inside the
	/// trimmer's quiet period.
	pub fn into_inner(mut self) -> T {
		self.0.take().expect("a settled result is taken only once")
	}
}

impl<T> Drop for Settled<T> {
	#[inline]
	fn drop(&mut self) {
		released();
	}
}

impl<T: std::fmt::Debug> std::fmt::Debug for Settled<T> {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_tuple("Settled").field(&self.0).finish()
	}
}

impl<T: napi::bindgen_prelude::ToNapiValue> napi::bindgen_prelude::ToNapiValue for Settled<T> {
	unsafe fn to_napi_value(
		env: napi::sys::napi_env,
		mut val: Self,
	) -> napi::Result<napi::sys::napi_value> {
		let value = val.0.take().expect("a settled result is taken only once");
		// SAFETY: forwarded unchanged from the caller's contract.
		let converted = unsafe { T::to_napi_value(env, value) };
		// Report only now that the conversion has freed the result.
		drop(val);
		converted
	}
}

#[cfg(any(all(target_os = "linux", target_env = "gnu"), test))]
mod allocator {
	use std::time::{Duration, Instant};

	use parking_lot::{Condvar, Mutex, MutexGuard};

	/// Quiet time after the last job before trimming transient buffers and
	/// returning freed allocator pages.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const QUIET_PERIOD: Duration = Duration::from_secs(5);
	/// Per-cache idle TTL for hot reusable native tables (`SYNTAX_SET`, BPE/Jev/
	/// Claude tokenizers, gitoxide handles). Repeated calls keep `last_used_ms`
	/// fresh with a single relaxed atomic store, so active highlighting or
	/// tokenization never reloads synchronously; genuine idleness still evicts.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const HOT_CACHE_IDLE_TTL: Duration = Duration::from_secs(30);
	/// Idle TTL for pooled wasmtime parser stores (~16 MiB cap each, cheap to
	/// recreate).
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const WASM_PARSER_IDLE_TTL: Duration = Duration::from_secs(15);
	/// Idle TTL for compiled non-native WASM tree-sitter grammars so ordinary
	/// model waits (10-90s) never trigger repeated Cranelift recompilation.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const WASM_GRAMMAR_IDLE_TTL: Duration = Duration::from_secs(120);

	/// Running jobs, finished-work generation, and cold-cache notification bit.
	struct Activity {
		running:      usize,
		finished:     u64,
		trimmed:      u64,
		cache_loaded: bool,
	}

	impl Activity {
		/// Work finished since the last trim and none running: the generation a
		/// trim after the quiet period would cover.
		const fn pending(&self) -> Option<u64> {
			if self.running == 0 && self.finished != self.trimmed {
				Some(self.finished)
			} else {
				None
			}
		}
	}

	struct Trimmer {
		activity: Mutex<Activity>,
		idle:     Condvar,
	}

	impl Trimmer {
		const fn new() -> Self {
			Self {
				activity: Mutex::new(Activity {
					running:      0,
					finished:     0,
					trimmed:      0,
					cache_loaded: false,
				}),
				idle:     Condvar::new(),
			}
		}

		fn begin(&self) {
			self.activity.lock().running += 1;
		}

		fn end(&self) {
			let mut activity = self.activity.lock();
			activity.running -= 1;
			self.finish(activity);
		}

		/// Record finished work outside any job, such as a result freed on the
		/// JS thread.
		fn settled(&self) {
			self.finish(self.activity.lock());
		}

		/// Record that an idle-evictable native cache transitioned `None ->
		/// Some`.
		fn cache_loaded(&self) {
			let mut activity = self.activity.lock();
			activity.cache_loaded = true;
			if activity.running == 0 {
				self.idle.notify_one();
			}
		}

		fn finish(&self, mut activity: MutexGuard<'_, Activity>) {
			activity.finished += 1;
			if activity.running == 0 {
				self.idle.notify_one();
			}
		}

		/// Trim after each quiet period that follows finished work and sweep
		/// per-cache TTL expiries without waking on active caches; never returns.
		fn run(
			&self,
			quiet: Duration,
			mut on_work_quiet: impl FnMut() -> Option<Duration>,
			mut on_cache_sweep: impl FnMut() -> Option<Duration>,
		) -> ! {
			let mut activity = self.activity.lock();
			let mut next_cache_deadline: Option<Instant> = None;
			loop {
				if activity.running > 0 {
					self.idle.wait(&mut activity);
					continue;
				}
				if let Some(generation) = activity.pending() {
					if !self.idle.wait_for(&mut activity, quiet).timed_out() {
						continue;
					}
					if activity.pending() != Some(generation) {
						continue;
					}
					activity.trimmed = generation;
					activity.cache_loaded = false;
					let next_wait = MutexGuard::unlocked(&mut activity, &mut on_work_quiet);
					next_cache_deadline = next_wait.map(|wait| Instant::now() + wait);
					continue;
				}
				if activity.cache_loaded {
					activity.cache_loaded = false;
					let next_wait = MutexGuard::unlocked(&mut activity, &mut on_cache_sweep);
					next_cache_deadline = next_wait.map(|wait| Instant::now() + wait);
					continue;
				}
				if let Some(deadline) = next_cache_deadline {
					let wait = deadline.saturating_duration_since(Instant::now());
					if !wait.is_zero() && !self.idle.wait_for(&mut activity, wait).timed_out() {
						continue;
					}
					if activity.running > 0 || activity.pending().is_some() {
						continue;
					}
					activity.cache_loaded = false;
					let next_wait = MutexGuard::unlocked(&mut activity, &mut on_cache_sweep);
					next_cache_deadline = next_wait.map(|wait| Instant::now() + wait);
					continue;
				}
				self.idle.wait(&mut activity);
			}
		}
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	static TRIMMER: Trimmer = Trimmer::new();

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	fn ensure_started() {
		static STARTED: std::sync::Once = std::sync::Once::new();
		STARTED.call_once(|| {
			// Without the thread nothing is trimmed; the work itself is
			// unaffected.
			// Size the trimmer stack generously enough to drop wasmtime stores,
			// AST trees, syntax sets, and walk-cache ignore matchers even in
			// debug builds.
			let _ = std::thread::Builder::new()
				.name("pi-heap-trim".into())
				.stack_size(512 * 1024)
				.spawn(|| TRIMMER.run(QUIET_PERIOD, release_unused_pages, sweep_expired_caches));
			napi::bindgen_prelude::set_external_release_hook(super::released);
		});
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	pub(super) fn begin() {
		ensure_started();
		TRIMMER.begin();
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	pub(super) fn end() {
		TRIMMER.end();
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	pub(super) fn settled() {
		ensure_started();
		TRIMMER.settled();
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	pub(super) fn cache_loaded() {
		ensure_started();
		TRIMMER.cache_loaded();
	}

	/// Idle ceiling retained in the AST parse cache after native work goes
	/// quiet.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const IDLE_PARSE_CACHE_MAX_ENTRIES: usize = 4;
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const IDLE_PARSE_CACHE_MAX_BYTES: usize = 1 << 20;
	/// Idle ceiling retained in the directory-walk cache after native work goes
	/// quiet.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const IDLE_WALK_CACHE_MAX_BYTES: usize = 1 << 20;

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	fn merge_expiry(acc: Option<Duration>, next: Option<Duration>) -> Option<Duration> {
		match (acc, next) {
			(Some(a), Some(b)) => Some(a.min(b)),
			(a, b) => a.or(b),
		}
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	fn sweep_caches() -> (bool, Option<Duration>) {
		let (syntax_rel, syntax_next) =
			crate::highlight::release_idle_syntax_set_older_than(HOT_CACHE_IDLE_TTL);
		let (utok_rel, utok_next) = crate::utok::release_idle_tables_older_than(HOT_CACHE_IDLE_TTL);
		let (git_rel, git_next) = omp_vcs::release_idle_git_handles_older_than(HOT_CACHE_IDLE_TTL);
		let (wasm_rel, wasm_next) = omp_ast::language::grammar::release_idle_wasm_parsers_with_ttl(
			WASM_PARSER_IDLE_TTL,
			WASM_GRAMMAR_IDLE_TTL,
		);
		let next =
			merge_expiry(merge_expiry(syntax_next, utok_next), merge_expiry(git_next, wasm_next));
		(syntax_rel || utok_rel || git_rel || wasm_rel, next)
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	fn release_unused_pages() -> Option<Duration> {
		let (_released, next_expiry) = sweep_caches();
		omp_ast::parse_cache::trim_parse_cache_idle(
			IDLE_PARSE_CACHE_MAX_ENTRIES,
			IDLE_PARSE_CACHE_MAX_BYTES,
		);
		omp_xfs::walk::trim_idle_walk_cache(IDLE_WALK_CACHE_MAX_BYTES);
		// SAFETY: malloc_trim is thread-safe, accepts any padding size, and only
		// releases free allocator pages; live allocations remain valid.
		unsafe {
			libc::malloc_trim(0);
		}
		next_expiry
	}

	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	fn sweep_expired_caches() -> Option<Duration> {
		let (released, next_expiry) = sweep_caches();
		if released {
			// SAFETY: malloc_trim is thread-safe, accepts any padding size, and
			// only releases free allocator pages; live allocations remain valid.
			unsafe {
				libc::malloc_trim(0);
			}
		}
		next_expiry
	}

	#[cfg(test)]
	mod tests {
		use std::sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
			mpsc,
		};

		use super::*;

		/// Run a trimmer on its own thread; the thread outlives the test, parked.
		fn spawn_trimmer(
			quiet: Duration,
			mut release: impl FnMut() + Send + 'static,
		) -> Arc<Trimmer> {
			let trimmer = Arc::new(Trimmer::new());
			let runner = Arc::clone(&trimmer);
			std::thread::spawn(move || {
				runner.run(
					quiet,
					move || {
						release();
						None
					},
					|| None,
				)
			});
			trimmer
		}

		#[test]
		fn trims_once_per_quiet_period_after_work_and_never_while_work_runs() {
			const QUIET: Duration = Duration::from_millis(50);
			let (trimmed_tx, trimmed) = mpsc::channel();
			let trimmer = spawn_trimmer(QUIET, move || trimmed_tx.send(()).unwrap());

			// Nothing has run yet, so there is nothing to trim.
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());

			// Overlapping jobs: the first ending must not trim under the second.
			trimmer.begin();
			trimmer.begin();
			trimmer.end();
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());
			trimmer.end();
			trimmed
				.recv_timeout(Duration::from_secs(10))
				.expect("trim after the quiet period");

			// Staying idle does not trim the same work again.
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());

			// A job still running when the quiet period ends defers the trim.
			trimmer.begin();
			trimmer.end();
			trimmer.begin();
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());
			trimmer.end();
			trimmed
				.recv_timeout(Duration::from_secs(10))
				.expect("trim once that job ends");
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());
		}

		#[test]
		fn work_during_a_trim_neither_blocks_nor_goes_untrimmed() {
			const QUIET: Duration = Duration::from_millis(20);
			let (entered_tx, entered) = mpsc::channel();
			let (proceed_tx, proceed) = mpsc::channel::<()>();
			let trimmer = spawn_trimmer(QUIET, move || {
				entered_tx.send(()).unwrap();
				proceed.recv().unwrap();
			});

			trimmer.begin();
			trimmer.end();
			entered
				.recv_timeout(Duration::from_secs(10))
				.expect("first trim");
			// The first trim is still running: jobs must start and finish freely.
			trimmer.begin();
			trimmer.end();
			proceed_tx.send(()).unwrap();
			entered
				.recv_timeout(Duration::from_secs(10))
				.expect("trim covering the later job");
			proceed_tx.send(()).unwrap();
		}

		#[test]
		fn a_result_settled_after_the_trim_is_trimmed_again_but_not_under_running_work() {
			const QUIET: Duration = Duration::from_millis(50);
			let (trimmed_tx, trimmed) = mpsc::channel();
			let trimmer = spawn_trimmer(QUIET, move || trimmed_tx.send(()).unwrap());

			trimmer.begin();
			trimmer.end();
			trimmed
				.recv_timeout(Duration::from_secs(10))
				.expect("trim after the job");
			// The JS thread converts the result late, freeing its allocations.
			trimmer.settled();
			trimmed
				.recv_timeout(Duration::from_secs(10))
				.expect("trim after the result is freed");

			// A settlement while another job runs waits for that job.
			trimmer.begin();
			trimmer.settled();
			assert!(trimmed.recv_timeout(QUIET * 4).is_err());
			trimmer.end();
			trimmed
				.recv_timeout(Duration::from_secs(10))
				.expect("trim once that job ends");
		}

		#[test]
		fn cache_ttl_keeps_warm_caches_resident_and_evicts_once_idle() {
			const TTL: Duration = Duration::from_millis(80);
			let last_used = Arc::new(std::sync::atomic::AtomicU64::new(super::super::now_ms()));
			let evicted = Arc::new(AtomicUsize::new(0));
			let (evicted_tx, evicted_rx) = mpsc::channel();

			let last_for_sweep = Arc::clone(&last_used);
			let evicted_for_sweep = Arc::clone(&evicted);
			let trimmer = Arc::new(Trimmer::new());
			let runner = Arc::clone(&trimmer);
			std::thread::spawn(move || {
				runner.run(
					Duration::from_millis(20),
					|| None,
					move || {
						let last = last_for_sweep.load(Ordering::Relaxed);
						if last == 0 {
							return None;
						}
						let ttl_ms = u64::try_from(TTL.as_millis()).unwrap_or(u64::MAX);
						let age = super::super::now_ms().saturating_sub(last);
						if age < ttl_ms {
							return Some(Duration::from_millis(ttl_ms - age));
						}
						last_for_sweep.store(0, Ordering::Relaxed);
						evicted_for_sweep.fetch_add(1, Ordering::Relaxed);
						let _ = evicted_tx.send(());
						None
					},
				)
			});

			trimmer.cache_loaded();
			// Repeated touches every 30ms keep the cache alive across >2x TTL.
			for _ in 0..6 {
				std::thread::sleep(Duration::from_millis(30));
				last_used.store(super::super::now_ms(), Ordering::Relaxed);
			}
			assert_eq!(evicted.load(Ordering::Relaxed), 0, "warm cache must not evict");

			// Stopping touches lets the cache evict once after TTL.
			evicted_rx
				.recv_timeout(Duration::from_secs(5))
				.expect("cache must evict after TTL");
			assert_eq!(evicted.load(Ordering::Relaxed), 1);
		}
	}
}
