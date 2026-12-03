//! Lazy gitoxide handle management for [`GitRepo`](super::GitRepo).
//!
//! Owns the single place a `gix::ThreadSafeRepository` is opened: isolated
//! from ambient `GIT_DIR`/`GIT_INDEX_FILE`-style environment overrides (the
//! wrapper always operates on the discovered repository), while still honoring
//! user/system config for identity and diff settings. Reftable repositories
//! must never be opened here — callers route those through [`super::cli`].

use std::{
	sync::{
		Arc, Mutex, OnceLock, PoisonError, Weak,
		atomic::{AtomicU64, Ordering},
	},
	time::{Duration, Instant},
};

use gix::{
	open::{Options, Permissions, permissions},
	sec::{Permission, Trust},
};

use super::GitRepo;
use crate::error::{Error, Result};

static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();

#[inline]
fn monotonic_now_ms() -> u64 {
	let elapsed = MONOTONIC_EPOCH
		.get_or_init(Instant::now)
		.elapsed()
		.as_millis();
	u64::try_from(elapsed).unwrap_or(u64::MAX).saturating_add(1)
}

/// Thread-safe gitoxide repository slot with monotonic last-used tracking so
/// actively queried repositories stay warm across short idle trims.
pub struct GixSlot {
	repo:         Mutex<Option<gix::ThreadSafeRepository>>,
	last_used_ms: AtomicU64,
}

impl GixSlot {
	pub(crate) const fn new() -> Self {
		Self { repo: Mutex::new(None), last_used_ms: AtomicU64::new(0) }
	}
}

/// Weak references to live [`GitRepo`] handle slots so idle memory trim can
/// release cached gitoxide packfile/odb/config caches (~5 MiB per repo)
/// without invalidating long-lived JS `VcsRepo` wrappers.
static OPEN_GIX_HANDLES: Mutex<Vec<Weak<GixSlot>>> = Mutex::new(Vec::new());

fn register_handle(slot: &Arc<GixSlot>) {
	let weak = Arc::downgrade(slot);
	let mut handles = OPEN_GIX_HANDLES
		.lock()
		.unwrap_or_else(PoisonError::into_inner);
	handles.retain(|existing| existing.strong_count() > 0);
	if !handles.iter().any(|existing| existing.ptr_eq(&weak)) {
		handles.push(weak);
	}
}

/// Releases every cached gitoxide repository handle unconditionally.
pub fn release_idle_handles() -> bool {
	release_idle_handles_older_than(Duration::ZERO).0
}

/// Releases cached gitoxide repository handles untouched for at least
/// `min_idle`.
///
/// Returns `(released_any, next_expiry)` where `next_expiry` is the shortest
/// remaining wait before another resident handle reaches `min_idle`.
pub fn release_idle_handles_older_than(min_idle: Duration) -> (bool, Option<Duration>) {
	let now = monotonic_now_ms();
	let min_idle_ms = u64::try_from(min_idle.as_millis()).unwrap_or(u64::MAX);
	let slots: Vec<Arc<GixSlot>> = {
		let mut handles = OPEN_GIX_HANDLES
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		let mut live = Vec::with_capacity(handles.len());
		handles.retain(|weak| match weak.upgrade() {
			Some(slot) => {
				live.push(slot);
				true
			},
			None => false,
		});
		live
	};
	let mut dropped = Vec::new();
	let mut next_expiry_ms: Option<u64> = None;
	for slot in slots {
		let last = slot.last_used_ms.load(Ordering::Relaxed);
		if last == 0 {
			continue;
		}
		let age = now.saturating_sub(last);
		if age < min_idle_ms {
			let remaining = min_idle_ms - age;
			next_expiry_ms = Some(next_expiry_ms.map_or(remaining, |cur| cur.min(remaining)));
			continue;
		}
		let mut guard = slot.repo.lock().unwrap_or_else(PoisonError::into_inner);
		let current_last = slot.last_used_ms.load(Ordering::Relaxed);
		if current_last == 0 {
			continue;
		}
		let current_age = monotonic_now_ms().saturating_sub(current_last);
		if current_age < min_idle_ms {
			let remaining = min_idle_ms - current_age;
			next_expiry_ms = Some(next_expiry_ms.map_or(remaining, |cur| cur.min(remaining)));
			continue;
		}
		if let Some(repo) = guard.take() {
			slot.last_used_ms.store(0, Ordering::Relaxed);
			dropped.push(repo);
		}
	}
	let released = !dropped.is_empty();
	drop(dropped);
	(released, next_expiry_ms.map(Duration::from_millis))
}

impl GitRepo {
	/// Thread-local gitoxide repository for this checkout, opening the shared
	/// thread-safe handle on first use (or reopening after idle eviction).
	///
	/// Errors on reftable repositories: they are unreadable in-process and
	/// every operation on them must use the CLI fallback instead.
	pub(crate) fn gix(&self) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		{
			let guard = self.gix.repo.lock().unwrap_or_else(PoisonError::into_inner);
			if let Some(repo) = guard.as_ref() {
				self
					.gix
					.last_used_ms
					.store(monotonic_now_ms(), Ordering::Relaxed);
				return Ok(repo.to_thread_local());
			}
		}
		let opened = open_discovered(self, open_options())?;
		let (local, discarded) = {
			let mut guard = self.gix.repo.lock().unwrap_or_else(PoisonError::into_inner);
			// A concurrent open may have won the race; drop the losing handle
			// outside the lock.
			if let Some(existing) = guard.as_ref() {
				self
					.gix
					.last_used_ms
					.store(monotonic_now_ms(), Ordering::Relaxed);
				(existing.to_thread_local(), Some(opened))
			} else {
				let local = opened.to_thread_local();
				*guard = Some(opened);
				self
					.gix
					.last_used_ms
					.store(monotonic_now_ms(), Ordering::Relaxed);
				(local, None)
			}
		};
		drop(discarded);
		register_handle(&self.gix);
		Ok(local)
	}

	/// Freshly opened gitoxide repository, bypassing the cached handle.
	///
	/// The cached handle snapshots config and refs at first open; callers that
	/// must observe out-of-band mutations (config writes, remote edits) pay
	/// for a fresh open instead.
	pub(crate) fn gix_fresh(&self) -> Result<gix::Repository> {
		self.open_fresh(open_options())
	}

	/// Freshly opened handle for the commit path, with the `GIT_*` config that
	/// [`commit_open_options`] allows. Never build pathspecs on it.
	pub(crate) fn gix_commit(&self) -> Result<gix::Repository> {
		self.open_fresh(commit_open_options())
	}

	fn open_fresh(&self, options: Options) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		Ok(open_discovered(self, options)?.to_thread_local())
	}
}

/// Open the discovered `.git` entry (directory, or gitfile for linked
/// worktrees and separate git dirs).
///
/// Never pass the checkout root: gix treats any `*.git` path as the metadata
/// directory itself instead of probing `<path>/.git`, so a checkout named
/// `repo.git` would fail to open. The entry also keeps gix deriving the work
/// tree from it, which the resolved `git_dir` alone cannot for separate git
/// dirs.
fn open_discovered(repo: &GitRepo, options: Options) -> Result<gix::ThreadSafeRepository> {
	options
		.open(&repo.info().git_entry_path)
		.map_err(|err| Error::backend("git open", err))
}

/// Load the persisted worktree index straight from disk, reconstructing it from
/// `HEAD^{tree}` (or an empty index when `HEAD` is unborn) if no index file
/// exists.
///
/// Reads bypass gix's shared, mtime-gated index snapshot. The cached
/// [`gix`](GitRepo::gix) handle shares one
/// `SharedFileSnapshot<gix_index::File>` across every thread-local clone and
/// only reloads it when the index file's mtime is *strictly* newer than the
/// snapshot — gix's freshness check is deliberately sub-second-racy (`gix_fs`
/// `recent_snapshot` notes it "relies on sub-section precision or else is a
/// race … up to the caller"). The in-process mutators here write a fresh index
/// within the same mtime tick as the read that populated the snapshot, so a
/// later read through that snapshot would return the pre-mutation index — e.g.
/// a commit right after staging sees an unchanged tree and fails with "nothing
/// to commit, working tree clean". Reading the index from disk makes
/// mutate→read deterministic regardless of filesystem timestamp granularity.
pub(crate) fn load_index_or_head(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(&err) => Ok(repo
			.index_or_load_from_head_or_empty()
			.map_err(|err| Error::backend(op, err))?
			.into_owned()),
		Err(err) => Err(Error::backend(op, err)),
	}
}

fn is_missing_index_file(err: &gix::Error) -> bool {
	err.downcast_any_ref::<gix::index::file::init::OpenError>()
		.is_some_and(|err| err.source.kind() == std::io::ErrorKind::NotFound)
}

/// Load the persisted worktree index straight from disk, falling back to an
/// empty index (never `HEAD^{tree}`) when no index file exists.
///
/// Same snapshot-bypass rationale as [`load_index_or_head`]; the empty-index
/// fallback matches gix's [`index_or_empty`](gix::Repository::index_or_empty).
pub(crate) fn load_index_or_empty(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(&err) => Ok(repo
			.index_or_empty()
			.map_err(|err| Error::backend(op, err))?
			.into_owned_or_cloned()),
		Err(err) => Err(Error::backend(op, err)),
	}
}

/// Start a status query over an explicitly supplied index.
pub(crate) fn status_with_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
	index: gix::index::File,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	Ok(repo
		.status(gix::progress::Discard)
		.map_err(|err| Error::backend(op, err))?
		.index(index.into()))
}

/// Start a status query with an index loaded directly from disk.
///
/// Supplying the index is required even after other read paths bypass the
/// shared snapshot: [`gix::Repository::status`] otherwise reacquires that same
/// mtime-gated snapshot internally.
pub(crate) fn status_with_fresh_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	status_with_index(repo, op, load_index_or_empty(repo, op)?)
}

/// Open options for repositories the agent operates on.
///
/// - Environment: deny `GIT_*` location/object overrides — operations bind to
///   the discovered repository, mirroring the env-stripping the subprocess
///   wrapper performed. Home/XDG stay allowed so user config resolves.
/// - Config: user/system/git config allowed (identity, diff drivers), without
///   ever executing the git binary for its install-prefix config.
/// - Trust: full. This is a local dev tool operating on the user's own
///   checkout; ownership quarantine would only reject repos the user already
///   chose to work in.
fn open_options() -> Options {
	open_options_with(Permission::Deny)
}

/// [`open_options`] for the commit path (`commitCreate` and its hooks), with
/// `GIT_*` variables allowed as `git commit` allows them: gix reads
/// `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` under
/// `git_prefix`, so the identity and hooks the user's global config names take
/// effect (#19819). The same gate lets `GIT_*_PATHSPECS` reach every pathspec
/// gix builds, so use this handle only for commit-path config reads; the
/// commit path builds no pathspec.
fn commit_open_options() -> Options {
	open_options_with(Permission::Allow)
}

fn open_options_with(prefix: Permission) -> Options {
	Options::default()
		.permissions(Permissions {
			env:        permissions::Environment {
				xdg_config_home: Permission::Allow,
				home:            Permission::Allow,
				http_transport:  Permission::Deny,
				identity:        Permission::Allow,
				objects:         Permission::Deny,
				git_prefix:      prefix,
				other:           Permission::Deny,
				ssh_prefix:      Permission::Deny,
			},
			config:     permissions::Config::all(),
			attributes: permissions::Attributes::all(),
		})
		.with(Trust::Full)
}

/// The index at `index_path`, or the repository's when `None`; `None` when an
/// alternate index does not exist yet.
pub(crate) fn load_index_at(
	repo: &gix::Repository,
	index_path: Option<&std::path::Path>,
) -> Result<Option<gix::index::File>> {
	let Some(path) = index_path else {
		return load_index_or_head(repo, "git read index").map(Some);
	};
	match std::fs::metadata(path) {
		Ok(_) => gix::index::File::at(
			path,
			repo.object_hash(),
			false,
			gix::index::decode::Options::default(),
		)
		.map(Some)
		.map_err(|err| Error::backend("git read alternate index", err)),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(err) => Err(err.into()),
	}
}

#[cfg(test)]
mod tests {
	use std::process::Command;

	use super::*;
	use crate::types::DiffOptions;

	#[test]
	fn release_idle_handles_drops_and_reopens_gitoxide_handle() {
		let dir = tempfile::tempdir().expect("tempdir");
		let git = |args: &[&str]| {
			let status = Command::new("git")
				.args(args)
				.current_dir(dir.path())
				.status()
				.expect("run git");
			assert!(status.success(), "git {args:?} failed");
		};
		git(&["init", "-q"]);
		std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write initial file");
		git(&["add", "a.txt"]);
		git(&[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-q",
			"-m",
			"init",
		]);
		std::fs::write(dir.path().join("a.txt"), "world\n").expect("modify file");

		let repo = GitRepo::require(dir.path()).expect("discover git repo");
		let diff_before = repo
			.diff_text(&DiffOptions::default())
			.expect("diff before eviction");
		assert!(diff_before.contains("+world"), "expected diff to show modified line: {diff_before}");
		assert!(release_idle_handles(), "idle eviction should release populated gix handle");
		assert!(!release_idle_handles(), "second immediate eviction should be a no-op");

		let diff_after = repo
			.diff_text(&DiffOptions::default())
			.expect("diff after eviction");
		assert_eq!(diff_after, diff_before);
		assert!(
			release_idle_handles(),
			"reopened gix handle should be registered and evictable again"
		);
	}
}
