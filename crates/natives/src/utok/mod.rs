//! Universal offline tokenizer.
//!
//! Exact token counting (and, where meaningful, encoding) for six model
//! families, with all vocabulary data zstd-compressed and embedded in the
//! binary. No network, no files, no external tokenizer runtimes.
//!
//! | [`Encoding`] | family | mechanism |
//! |---|---|---|
//! | `O200kBase` | GPT-4o / o1 / GPT-5+ | byte-level BPE (tiktoken ranks) |
//! | `Cl100kBase` | GPT-3.5 / GPT-4 | byte-level BPE |
//! | `ClaudeV3` / `ClaudeV47` / `ClaudeV5` / `ClaudeV5Sonnet` | Claude generations | ctok count reconstruction (count-only) |
//! | `Qwen3` | Qwen 3.5 / 3.6 / 3.8 (248k vocab) | byte-level BPE + NFC |
//! | `DeepSeekV3` | `DeepSeek` V3 … V4 | byte-level BPE, 3-stage split chain |
//! | `KimiK2` | Kimi K2 … K3 | byte-level BPE (tiktoken ranks) |
//! | `Glm5` | GLM-5.x (exact), GLM-4.x (near-exact) | byte-level BPE, `ignore_merges` |
//! | `Jev` | `TypeSafe` Jev 1.13 | measured whole-word vocab + restricted o200k BPE (count-only) |
//!
//! Semantics are `encode_ordinary`: plain content, no special tokens, no
//! chat-template frame. This matches budget-estimation use where fragments
//! are summed.
//!
//! Input is encoding-generic ([`Utf`]): `&str`/`String` (UTF-8), `&[u16]`
//! (UTF-16, e.g. a JS string over napi) and `&[u32]` (UTF-32) tokenize
//! natively in their own code units — no UTF-8 transcode, no scratch
//! buffer. The pre-tokenizer scans a codepoint [`Cursor`], and rank tables
//! lazily expand per-flavor lookup views (`bpe.rs`). Valid text yields
//! flavor-invariant ids/counts; malformed units decode permissively as
//! U+FFFD (matching a lossy JS crossing).

mod bpe;
mod claude;
mod jev;
mod pretoken;
mod scan;
mod tables;
mod utf;
pub use self::{
	bpe::RankTable,
	utf::{Cursor, Unit, Utf},
};

/// A tokenizer family. Copy-cheap; all state is in lazily-initialized
/// process-wide tables (first use pays one zstd decode of ~0.5–1 MB).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Encoding {
	/// GPT-4o / o1 / GPT-5 (`OpenAI` default).
	O200kBase,
	/// GPT-3.5 / GPT-4 / older `OpenAI`.
	Cl100kBase,
	/// Claude 3 through Opus 4.6 (and every non-opus Claude < 5).
	ClaudeV3,
	/// Claude Opus 4.7–4.9.
	ClaudeV47,
	/// Claude Opus 5+.
	ClaudeV5,
	/// Claude Sonnet/Fable 5+ (non-opus 5-series frame variant).
	ClaudeV5Sonnet,
	/// Qwen 3.5 / 3.6 / 3.8 (248,044-token vocabulary, NFC input).
	Qwen3,
	/// `DeepSeek` V3 / V3.1 / V3.2 / R1 / V4 (identical base BPE).
	DeepSeekV3,
	/// Kimi K2 / K2.5 / K3 (163,584-token base vocabulary).
	KimiK2,
	/// GLM-5 (154,820-token vocabulary; ID-preserving superset of GLM-4.x).
	Glm5,
	/// `TypeSafe` Jev 1.13 `state` input tokens (measured reconstruction).
	Jev,
}

impl Encoding {
	/// Exact content token count of `text` (no specials, no message frame),
	/// in any UTF flavor.
	pub fn count<T: Utf + ?Sized>(self, text: &T) -> u32 {
		match self {
			Self::ClaudeV3 => claude::content_token_count(text.units(), claude::Family::V3),
			Self::ClaudeV47 => claude::content_token_count(text.units(), claude::Family::V47),
			Self::ClaudeV5 => claude::content_token_count(text.units(), claude::Family::V5),
			Self::ClaudeV5Sonnet => {
				claude::content_token_count(text.units(), claude::Family::V5Sonnet)
			},
			Self::Jev => jev::content_token_count(text.units()),
			_ => tables::bpe_for(self).count(text.units()),
		}
	}

	/// Token ids for `text`, in any UTF flavor.
	///
	/// `None` for the Claude families and Jev: both are reconstructed from
	/// counts, not boundaries, so no id sequence exists.
	pub fn encode<T: Utf + ?Sized>(self, text: &T) -> Option<Vec<u32>> {
		match self {
			Self::ClaudeV3 | Self::ClaudeV47 | Self::ClaudeV5 | Self::ClaudeV5Sonnet | Self::Jev => {
				None
			},
			_ => Some(tables::bpe_for(self).encode(text.units())),
		}
	}
}

/// Drops decoded multi-MiB BPE and Jev rank tables unconditionally (for tests).
#[cfg(test)]
pub(crate) fn release_idle_tables() -> bool {
	release_idle_tables_older_than(std::time::Duration::ZERO).0
}

/// Drops decoded BPE and Jev rank tables untouched for at least `min_idle`.
/// Returns `(released_any, next_expiry)`.
pub(crate) fn release_idle_tables_older_than(
	min_idle: std::time::Duration,
) -> (bool, Option<std::time::Duration>) {
	let (bpe_released, bpe_next) = tables::release_idle_bpe_tables_older_than(min_idle);
	let (jev_released, jev_next) = jev::release_idle_jev_older_than(min_idle);
	let next = match (bpe_next, jev_next) {
		(Some(a), Some(b)) => Some(a.min(b)),
		(a, b) => a.or(b),
	};
	(bpe_released | jev_released, next)
}

#[cfg(test)]
mod eviction_tests {
	use super::*;

	#[test]
	fn idle_eviction_releases_tables_and_preserves_counts() {
		let sample = "The quick brown fox jumps over 123 lazy dogs — 日本語テスト.";
		let o200k_before = Encoding::O200kBase.count(sample);
		let jev_before = Encoding::Jev.count(sample);
		assert!(release_idle_tables(), "loaded tables should report eviction");
		assert_eq!(Encoding::O200kBase.count(sample), o200k_before);
		assert_eq!(Encoding::Jev.count(sample), jev_before);
	}
}

#[cfg(test)]
#[path = "tests"]
mod tests {
	#[path = "claude.rs"]
	mod claude;
	#[path = "deepseek.rs"]
	mod deepseek;
	#[path = "glm.rs"]
	mod glm;
	#[path = "jev.rs"]
	mod jev;
	#[path = "kimi.rs"]
	mod kimi;
	#[path = "openai.rs"]
	mod openai;
	#[path = "qwen.rs"]
	mod qwen;
	#[path = "rank_table.rs"]
	mod rank_table;
}
