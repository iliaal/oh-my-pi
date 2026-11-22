//! Offline reconstruction of `TypeSafe` Jev's input-token counts (`jev-1.13`).
//!
//! Jev reports only `usage.input_tokens`, so this model was recovered from
//! counts alone: ~639k probes against the live System One API, split into a
//! vocabulary by difference measurements inside neutral padding, then fitted
//! until every recorded count matched (see `data/README.md`). Like the
//! Claude families it reconstructs counts, not token ids.
//!
//! Pipeline for one `state` string:
//!
//! 1. NFC-normalize, then split with Qwen3.5's pre-tokenizer (single digits,
//!    contractions split off, combining marks glued to letters): the same
//!    [`Splitter::Qwen`] scanner and `nfc` flag as [`Encoding::Qwen3`].
//! 2. A piece that is a whole-word entry costs 1. The whole-word vocabulary is
//!    (almost exactly) the o200k tokens that are also Qwen3.5 tokens, plus
//!    every base token.
//! 3. Any other piece is cut into [`WINDOW`]-byte windows, and each window runs
//!    tiktoken's byte-pair merge with o200k ranks, restricted to a ~54k-token
//!    base subset of o200k. Whole-piece hits in the base table are *not*
//!    short-circuited ([`RankTable::count_merged`]): `token` is a whole word
//!    but not a base token, so `tokenize` costs 3.
//!
//! Both sets are o200k subsets but keep their own rank tables: merging
//! through the shared o200k table behind a rank-membership filter priced
//! every lookup twice and counted ~23% slower.
//!
//! Counts are state *content*: the request frame (question text, template,
//! 269 tokens for a minimal one-noul request) is excluded, matching the
//! other families' "no chat-template frame" semantics.
//!
//! [`Encoding::Qwen3`]: crate::utok::Encoding::Qwen3

use std::{
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
	time::Duration,
};

use parking_lot::RwLock;

use crate::utok::{
	bpe::{self, PieceMemo, RankTable},
	pretoken::Splitter,
	utf::Unit,
};

/// Longest byte span one merge run covers: longer pieces are merged in
/// independent windows (measured: a random consonant run matches unwindowed
/// merging through 513 bytes and diverges at 514, and a Lao word gains a token
/// once it crosses byte 512 mid-character).
const WINDOW: usize = 512;

struct Jev {
	/// Base merge table (o200k ranks, non-base slots empty).
	base:  RankTable,
	/// Whole-word entries; only membership is read.
	whole: RankTable,
}

static JEV: RwLock<Option<Arc<Jev>>> = RwLock::new(None);
static JEV_LAST_USED_MS: AtomicU64 = AtomicU64::new(0);

fn jev() -> Arc<Jev> {
	{
		let guard = JEV.read();
		if let Some(tables) = guard.as_ref() {
			JEV_LAST_USED_MS.store(crate::memory::now_ms(), Ordering::Relaxed);
			return Arc::clone(tables);
		}
	}
	let (loaded, freshly_loaded) = {
		let mut slot = JEV.write();
		if let Some(tables) = slot.as_ref() {
			JEV_LAST_USED_MS.store(crate::memory::now_ms(), Ordering::Relaxed);
			(Arc::clone(tables), false)
		} else {
			let tables = Arc::new(Jev {
				base:  RankTable::parse_with_id(include_bytes!("../../data/jev_base.bin.zst"), 7),
				whole: RankTable::parse_with_id(include_bytes!("../../data/jev_whole.bin.zst"), 8),
			});
			*slot = Some(Arc::clone(&tables));
			JEV_LAST_USED_MS.store(crate::memory::now_ms(), Ordering::Relaxed);
			(tables, true)
		}
	};
	if freshly_loaded {
		crate::memory::cache_loaded();
	}
	loaded
}

/// Drops the decoded Jev rank tables (~8.9 MiB) only if untouched for `min_idle`.
pub(crate) fn release_idle_jev_older_than(min_idle: Duration) -> (bool, Option<Duration>) {
	let last = JEV_LAST_USED_MS.load(Ordering::Relaxed);
	if last == 0 {
		return (false, None);
	}
	let min_idle_ms = u64::try_from(min_idle.as_millis()).unwrap_or(u64::MAX);
	let age = crate::memory::now_ms().saturating_sub(last);
	if age < min_idle_ms {
		return (false, Some(Duration::from_millis(min_idle_ms - age)));
	}
	let dropped = {
		let mut slot = JEV.write();
		let current_last = JEV_LAST_USED_MS.load(Ordering::Relaxed);
		if current_last == 0 {
			return (false, None);
		}
		let current_age = crate::memory::now_ms().saturating_sub(current_last);
		if current_age < min_idle_ms {
			return (false, Some(Duration::from_millis(min_idle_ms - current_age)));
		}
		JEV_LAST_USED_MS.store(0, Ordering::Relaxed);
		slot.take()
	};
	let released = dropped.is_some();
	drop(dropped);
	(released, None)
}

/// Jev input-token count of `units` (any UTF flavor) as state content,
/// excluding the request frame. Valid text counts flavor-invariantly.
pub fn content_token_count<U: Unit>(units: &[U]) -> u32 {
	let jev = jev();
	PieceMemo::with(|memo| {
		let mut n = 0u32;
		bpe::for_each_piece(&Splitter::Qwen, true, units, &mut |piece| {
			n += if jev.whole.rank(piece).is_some() {
				1
			} else {
				piece
					.chunks(WINDOW)
					.map(|w| jev.base.count_merged(w, memo))
					.sum()
			};
		});
		n
	})
}
