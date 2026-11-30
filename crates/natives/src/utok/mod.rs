//! Universal offline tokenizer.
//!
//! Token counting (and, where meaningful, encoding) with vocabularies
//! zstd-compressed and embedded in the binary. No network or external files.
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
//! | `Qwen2` | Qwen 2 / 2.5 / 3.0, Xiaomi `MiMo` (151k vocab) | byte-level BPE + NFC, cl100k split with single digits |
//! | `MiniMax` | `MiniMax` Text-01 / M1 / M2.x / M3.x | byte-level BPE + NFC, o200k split |
//! | `Llama4` | Llama 4, Meta Muse Spark / Wonder / Ember / Glimmer | byte-level BPE, o200k split |
//! | `Gemma3` / `Gemma4` | select Gemini models | Google's local text vocabularies (Gemma 3 / Gemma 4 E4B) |
//! | `Gemini4` | Gemini 4 Argon / Hydrogen / Carbon / Neon | `SentencePiece` reconstructed from billed counts (count-only, approximate) |
//! | `Jev` | `TypeSafe` Jev 1.13 | measured whole-word vocab + restricted o200k BPE (count-only) |
//!
//! Counts plain content without applying a chat template or adding BOS/EOS.
//! Literal special-token spellings follow the selected tokenizer's text rules.
//!
//! Input is any [`xutf::Text`]: `&str` (UTF-8), `&[u16]` (UTF-16, e.g. a JS
//! string over napi) or `&[u32]` (UTF-32). The Gemma engines consume UTF-8;
//! the byte-BPE scanners [`decode`] codepoints straight off the original code
//! units. Valid text yields flavor-invariant ids/counts; lone surrogates
//! decode as U+FFFD (matching a lossy JS crossing).

mod bpe;
mod claude;
mod gemini4;
mod gemma3;
mod gemma4;
pub(crate) mod jev;
mod pretoken;
mod scan;
mod spm;
mod tables;
use std::{borrow::Cow, iter, slice};

use xutf::{Kind, Text, Unit};

pub use self::bpe::RankTable;

/// A tokenizer family. Copy-cheap; all state is in lazily-initialized
/// process-wide tables (loaded on first use).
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
	/// Qwen 2 / 2.5 / 3.0 and Xiaomi `MiMo` (151,643-token vocabulary, NFC
	/// input).
	Qwen2,
	/// `MiniMax` Text-01 through M3.x (200,000-token vocabulary, NFC input).
	MiniMax,
	/// Llama 4 and Meta's Muse Spark, Wonder, Ember and Glimmer
	/// (200,000-token vocabulary).
	Llama4,
	/// Gemma 3 `SentencePiece` tokenizer used by Google's local Gemini SDK.
	Gemma3,
	/// Gemma 4 E4B tokenizer used by Google's local Gemini SDK.
	Gemma4,
	/// Gemini 4 Argon / Hydrogen / Carbon / Neon, reconstructed from billed
	/// prompt counts; approximate.
	Gemini4,
	/// `TypeSafe` Jev 1.13 `state` input tokens (measured reconstruction).
	Jev,
}

impl Encoding {
	/// Content token count of `text` (no added specials or message frame),
	/// in any UTF flavor.
	pub fn count<T: Text + ?Sized>(self, text: &T) -> u32 {
		let units = text.as_units();
		match self {
			Self::ClaudeV3 => claude::content_token_count(units, claude::Family::V3),
			Self::ClaudeV47 => claude::content_token_count(units, claude::Family::V47),
			Self::ClaudeV5 => claude::content_token_count(units, claude::Family::V5),
			Self::ClaudeV5Sonnet => claude::content_token_count(units, claude::Family::V5Sonnet),
			Self::Gemma3 => gemma3::count(&lossy(units)),
			Self::Gemma4 => gemma4::count(&lossy(units)),
			Self::Gemini4 => gemini4::count(&lossy(units)),
			Self::Jev => jev::content_token_count(units),
			_ => tables::bpe_for(self).count(units),
		}
	}

	/// Token ids for `text`, in any UTF flavor.
	///
	/// `None` for count-only reconstructions and estimates.
	pub fn encode<T: Text + ?Sized>(self, text: &T) -> Option<Vec<u32>> {
		let units = text.as_units();
		match self {
			Self::ClaudeV3
			| Self::ClaudeV47
			| Self::ClaudeV5
			| Self::ClaudeV5Sonnet
			| Self::Gemini4
			| Self::Jev => None,
			Self::Gemma3 => Some(gemma3::encode(&lossy(units))),
			Self::Gemma4 => Some(gemma4::encode(&lossy(units))),
			_ => Some(tables::bpe_for(self).encode(units)),
		}
	}

	/// UTF-16 code-unit length of the longest prefix of `units` whose content
	/// token count is at most `max_tokens`, never ending on half a surrogate
	/// pair.
	pub fn truncate_u16(self, units: &[u16], max_tokens: u32) -> usize {
		match self {
			Self::ClaudeV3
			| Self::ClaudeV47
			| Self::ClaudeV5
			| Self::ClaudeV5Sonnet
			| Self::Gemma3
			| Self::Gemma4
			| Self::Gemini4 => {
				if self.count(units) <= max_tokens {
					units.len()
				} else {
					bpe::bisect_u16(self, units, max_tokens, units.len())
				}
			},
			Self::Jev => jev::truncate_u16(units, max_tokens),
			_ => tables::bpe_for(self).truncate_u16(units, max_tokens, self),
		}
	}
}

/// Drops decoded multi-MiB BPE, Jev, and Claude tokenizer tables
/// unconditionally (for tests).
#[cfg(test)]
pub(crate) fn release_idle_tables() -> bool {
	release_idle_tables_older_than(std::time::Duration::ZERO).0
}

/// Drops decoded BPE, Jev, and Claude tokenizer tables untouched for at least
/// `min_idle`. Returns `(released_any, next_expiry)`.
pub(crate) fn release_idle_tables_older_than(
	min_idle: std::time::Duration,
) -> (bool, Option<std::time::Duration>) {
	let (bpe_released, bpe_next) = tables::release_idle_bpe_tables_older_than(min_idle);
	let (jev_released, jev_next) = jev::release_idle_jev_older_than(min_idle);
	let (claude_released, claude_next) = claude::release_idle_claude_older_than(min_idle);
	let next = [bpe_next, jev_next, claude_next]
		.into_iter()
		.flatten()
		.min();
	(bpe_released | jev_released | claude_released, next)
}

#[cfg(test)]
mod eviction_tests {
	use super::*;

	/// Exhaustive brute-force oracle for exact longest valid UTF-16 prefix.
	fn exact_longest_u16(enc: Encoding, u16s: &[u16], max_tokens: u32) -> usize {
		for len in (0..=u16s.len()).rev() {
			if len > 0 && len < u16s.len() && (0xd800..=0xdbff).contains(&u16s[len - 1]) {
				continue;
			}
			if enc.count(&u16s[..len]) <= max_tokens {
				return len;
			}
		}
		0
	}

	#[test]
	fn idle_eviction_releases_tables_and_preserves_counts() {
		let sample = "The quick brown fox jumps over 123 lazy dogs — 日本語テスト.";
		let o200k_before = Encoding::O200kBase.count(sample);
		let jev_before = Encoding::Jev.count(sample);
		let claude_v3_before = Encoding::ClaudeV3.count(sample);
		let claude_v47_before = Encoding::ClaudeV47.count(sample);
		let claude_v5_before = Encoding::ClaudeV5.count(sample);
		assert!(release_idle_tables(), "loaded tables should report eviction");
		assert_eq!(Encoding::O200kBase.count(sample), o200k_before);
		assert_eq!(Encoding::Jev.count(sample), jev_before);
		assert_eq!(Encoding::ClaudeV3.count(sample), claude_v3_before);
		assert_eq!(Encoding::ClaudeV47.count(sample), claude_v47_before);
		assert_eq!(Encoding::ClaudeV5.count(sample), claude_v5_before);
	}

	#[test]
	fn claude_tables_respect_idle_ttl() {
		let sample = "Claude cache TTL check";
		let _ = Encoding::ClaudeV5.count(sample);
		let (released, next) = release_idle_tables_older_than(std::time::Duration::from_secs(60));
		assert!(!released, "recently used Claude table must not evict before TTL");
		assert!(next.is_some(), "warm Claude table must report remaining TTL");
	}

	#[test]
	fn jev_truncate_preserves_non_monotonic_whole_word_select() {
		// Regression: `"1".repeat(31999) + "SELECTING!"` at 32,000 tokens has
		// `"SEL"=1, "SELE"=2, "SELEC"=2, "SELECT"=1, "SELECTING"=2`. Binary
		// search inside `"SELECTING"` stopped at `"SEL"` (32002); exact
		// truncation must keep `"SELECT"` (32005, 32000 tokens).
		let text = format!("{}SELECTING!", "1".repeat(31_999));
		let u16s: Vec<u16> = text.encode_utf16().collect();
		let end = Encoding::Jev.truncate_u16(&u16s, 32_000);
		assert_eq!(end, 32_005);
		assert_eq!(String::from_utf16(&u16s[31_999..end]).unwrap(), "SELECT");
		assert_eq!(Encoding::Jev.count(&u16s[..end]), 32_000);
	}

	#[test]
	fn truncate_u16_matches_exact_oracle_across_unicode_punctuation_and_whitespace() {
		let cases = [
			"",
			"hello world foo bar baz",
			"SELECTING!",
			"   hello world",
			" I're",
			" I's",
			" I't",
			"\n  \n",
			"foo're bar've baz'll",
			"😀😁😂😃😄😅😆😇😈😉😊😋😌😍😎😏",
			"人人生而自由，在尊严和权利上一律平等。他们赋有理性和良心。",
			"cafe\u{0301} re\u{0301}sume\u{0301} nai\u{0308}ve SELECTING!",
			"a!@#$,.;:()[]{}<>/?\\|~`+=-_*&^% SELECTING! 12345",
			"   leading   and   trailing   ",
		];
		for enc in [
			Encoding::Jev,
			Encoding::O200kBase,
			Encoding::KimiK2,
			Encoding::Qwen3,
			Encoding::DeepSeekV3,
			Encoding::ClaudeV3,
			Encoding::ClaudeV5,
			Encoding::Qwen2,
			Encoding::MiniMax,
			Encoding::Llama4,
			Encoding::Gemma3,
			Encoding::Gemma4,
			Encoding::Gemini4,
		] {
			for text in cases {
				let u16s: Vec<u16> = text.encode_utf16().collect();
				let total = enc.count(u16s.as_slice());
				assert_eq!(enc.truncate_u16(&u16s, total), u16s.len(), "{enc:?} full fit {text:?}");
				assert_eq!(
					enc.truncate_u16(&u16s, total.saturating_add(10)),
					u16s.len(),
					"{enc:?} slack fit {text:?}"
				);
				for budget in [0u32, 1, 2, 3, 5, 10] {
					let got = enc.truncate_u16(&u16s, budget);
					let want = exact_longest_u16(enc, &u16s, budget);
					assert_eq!(
						got,
						want,
						"{enc:?} budget={budget} text={text:?} got_count={} want_count={}",
						enc.count(&u16s[..got]),
						enc.count(&u16s[..want]),
					);
				}
			}
		}
	}

	#[test]
	fn jev_truncate_long_single_piece_cjk_and_window_straddle_match_exact_oracle() {
		// Single Qwen piece spanning multiple 512-byte windows, with 3-byte UTF-8
		// CJK characters straddling every 512-byte boundary (512 % 3 == 2).
		let cjk_run =
			"人人生而自由在尊严和权利上一律平等他们赋有理性和良心并应以兄弟关系的精神相对待"
				.repeat(30);
		let u16s: Vec<u16> = cjk_run.encode_utf16().collect();
		for budget in [1u32, 100, 170, 171, 172, 340, 341, 342, 500, 900] {
			let got = Encoding::Jev.truncate_u16(&u16s, budget);
			let want = exact_longest_u16(Encoding::Jev, &u16s, budget);
			assert_eq!(
				got,
				want,
				"Jev long CJK budget={budget}: got_count={} want_count={}",
				Encoding::Jev.count(&u16s[..got]),
				Encoding::Jev.count(&u16s[..want]),
			);
		}
		// Large 40k-char single piece at 32k budget fits tightly without losing
		// budget.
		let huge = "人人生而自由在尊严和权利上一律平等".repeat(2_500);
		let huge_u16: Vec<u16> = huge.encode_utf16().collect();
		let end = Encoding::Jev.truncate_u16(&huge_u16, 32_000);
		let count = Encoding::Jev.count(&huge_u16[..end]);
		assert!(count <= 32_000, "huge CJK count {count} exceeded 32000");
		let next = bpe::next_u16_boundary(&huge_u16, end);
		assert!(
			Encoding::Jev.count(&huge_u16[..next]) > 32_000,
			"expected maximal prefix on huge CJK (end={end}, count={count})"
		);
	}
}

/// The codepoint at `units[i]` and its length in units.
///
/// [`xutf::Encoding::decode`], except that a lone surrogate decodes as
/// U+FFFD one unit at a time, as `String::from_utf16_lossy` and a JS
/// string's UTF-8 encoding treat it: xutf's permissive codec pairs a high
/// surrogate with whatever unit follows it. UTF-8 input is taken to be valid,
/// as a `str` is.
#[inline]
pub(crate) fn decode<U: Unit>(units: &[U], i: usize) -> (char, usize) {
	let unit = units[i].to_u32();
	// ASCII is one unit in every flavor; code and English text are mostly it.
	if unit < 0x80 {
		return (char::from(unit as u8), 1);
	}
	if <U::Native as xutf::Encoding>::KIND == Kind::Utf16
		&& (0xd800..0xdc00).contains(&unit)
		&& !units
			.get(i + 1)
			.is_some_and(|low| (0xdc00..0xe000).contains(&low.to_u32()))
	{
		return (char::REPLACEMENT_CHARACTER, 1);
	}
	let mut rest = &units[i..];
	let cp = <U::Native as xutf::Encoding>::decode(&mut rest);
	(char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER), units.len() - i - rest.len())
}

/// The codepoints of `units`, each from [`decode`].
pub(crate) fn chars<U: Unit>(units: &[U]) -> impl Iterator<Item = char> + '_ {
	let mut pos = 0;
	iter::from_fn(move || {
		(pos < units.len()).then(|| {
			let (c, len) = decode(units, pos);
			pos += len;
			c
		})
	})
}

/// `units` as bytes when they are UTF-8 code units.
#[inline]
pub(crate) fn utf8_units<U: Unit>(units: &[U]) -> Option<&[u8]> {
	(<U::Native as xutf::Encoding>::KIND == Kind::Utf8).then(|| {
		// SAFETY: `Unit` is sealed to `u8`/`u16`/`u32` and only `u8` is
		// natively UTF-8, so `U` is `u8`.
		unsafe { slice::from_raw_parts(units.as_ptr().cast::<u8>(), units.len()) }
	})
}

/// `units` as a string: borrowed when they are UTF-8, decoded by [`chars`]
/// otherwise.
pub(crate) fn lossy<U: Unit>(units: &[U]) -> Cow<'_, str> {
	match utf8_units(units) {
		Some(bytes) => String::from_utf8_lossy(bytes),
		None => Cow::Owned(chars(units).collect()),
	}
}

#[cfg(test)]
#[path = "tests"]
mod tests {
	#[path = "claude.rs"]
	mod claude;
	#[path = "deepseek.rs"]
	mod deepseek;
	#[path = "fixture.rs"]
	mod fixture;
	#[path = "glm.rs"]
	mod glm;
	#[path = "jev.rs"]
	mod jev;
	#[path = "kimi.rs"]
	mod kimi;
	#[path = "llama4.rs"]
	mod llama4;
	#[path = "minimax.rs"]
	mod minimax;
	#[path = "openai.rs"]
	mod openai;
	#[path = "qwen.rs"]
	mod qwen;
	#[path = "qwen2.rs"]
	mod qwen2;
	#[path = "rank_table.rs"]
	mod rank_table;
}
