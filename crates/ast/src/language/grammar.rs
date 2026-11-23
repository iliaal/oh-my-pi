//! Where each language's tree-sitter grammar comes from.
//!
//! Common languages link their grammar into the addon (`super::parsers`). The
//! rest are compiled to `.wasm` by
//! [stencil-hq/wasm-grammars](https://github.com/stencil-hq/wasm-grammars) and
//! published as `<file>.zst` assets of its
//! [`RELEASE`](super::wasm_grammars::RELEASE), which `bun run gen:grammars`
//! pins in [`super::wasm_grammars`]. The host
//! downloads a module into the directory set with [`set_grammar_dir`] the first
//! time it needs the language; [`WasmGrammar::load`] then reads it and keeps
//! the language for the life of the process.
//!
//! Only lexing runs in wasm: tree-sitter copies the parse tables into native
//! memory, so the resulting trees are ordinary native trees. A parser needs a
//! [`WasmStore`] to run a wasm grammar; [`parse`] borrows one from a bounded
//! process-wide pool, replacing it after [`WASM_STORE_BYTE_BUDGET`], and every
//! parse in this crate goes through it.
//!
//! `LanguageExt::get_ts_language` and `LanguageExt::ast_grep` panic for a wasm
//! grammar that is not installed, like ast-grep's own parse failures. Entry
//! points check [`GrammarSource::load`] first and treat
//! [`GrammarError::NotInstalled`] as "no tree" or report it.

#[cfg(feature = "wasm")]
use std::sync::LazyLock;
use std::{
	error::Error,
	fmt,
	path::PathBuf,
	sync::{
		Mutex, OnceLock, PoisonError, RwLock,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	time::{Duration, Instant},
};

static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();

#[inline]
fn monotonic_now_ms() -> u64 {
	let elapsed = MONOTONIC_EPOCH
		.get_or_init(Instant::now)
		.elapsed()
		.as_millis();
	u64::try_from(elapsed).unwrap_or(u64::MAX).saturating_add(1)
}

#[cfg(feature = "wasm")]
use anyhow::Context;
use anyhow::Result;
use tree_sitter::{Language, Parser, Tree};
#[cfg(feature = "wasm")]
use tree_sitter::{WasmStore, wasmtime::Engine};

/// Where a language's grammar comes from.
#[derive(Clone, Copy, Debug)]
pub enum GrammarSource {
	/// Linked into the addon.
	Native(fn() -> Language),
	/// Downloaded on demand (see the module docs).
	Wasm(&'static WasmGrammar),
}

impl GrammarSource {
	/// The grammar's language.
	///
	/// # Errors
	/// Only for [`Self::Wasm`]; see [`WasmGrammar::load`].
	pub fn load(self) -> Result<Language, GrammarError> {
		match self {
			Self::Native(language) => Ok(language()),
			Self::Wasm(grammar) => grammar.load(),
		}
	}
}

/// Languages whose grammar comes from a [`GrammarSource`].
pub trait LanguageGrammar {
	fn grammar(&self) -> GrammarSource;
}

/// A grammar published as a WebAssembly module (see the module docs).
#[derive(Debug)]
pub struct WasmGrammar {
	/// `SupportLang::canonical_name` of the language.
	pub language: &'static str,
	/// Name the module exports its language under (`tree_sitter_<symbol>`).
	pub symbol:   &'static str,
	/// File name in the grammar directory; the release asset is `<file>.zst`.
	pub file:     &'static str,
	/// Lowercase hex SHA-256 of the module.
	pub sha256:   &'static str,
	/// Byte size of the module.
	pub size:     u64,
	loaded:       RwLock<Option<Language>>,
	/// True when populated via [`Self::register`] or a test stand-in rather than
	/// loaded from a `.wasm` file on disk; idle trim leaves registered entries
	/// intact so tests do not lose stand-in grammars.
	registered:   AtomicBool,
	/// Monotonic millisecond timestamp (`>= 1`) of the last load or warm hit.
	last_used_ms: AtomicU64,
}

/// Why a wasm grammar is not available.
#[derive(Debug)]
pub enum GrammarError {
	/// No grammar directory is set, or the module is not in it yet.
	NotInstalled { language: &'static str },
	/// The module could not be read or is not a tree-sitter grammar.
	Invalid { language: &'static str, reason: String },
}

impl fmt::Display for GrammarError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::NotInstalled { language } => write!(f, "the {language} grammar is not installed"),
			Self::Invalid { language, reason } => {
				write!(f, "the {language} grammar is invalid: {reason}")
			},
		}
	}
}

impl Error for GrammarError {}

#[cfg(feature = "wasm")]
static ENGINE: LazyLock<Engine> = LazyLock::new(Engine::default);
static GRAMMAR_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
/// Serializes module loads: compiling one takes tens of milliseconds, which
/// every thread needing the grammar would otherwise repeat.
static LOAD_LOCK: Mutex<()> = Mutex::new(());

/// Source bytes a pooled wasm store may parse before [`parse`] retires it.
///
/// tree-sitter 0.25 looks up the wasm function on every scanner call
/// (`ts_wasm_store__call` → `wasmtime_table_get`), and wasmtime 29 registers
/// each looked-up function in the store until the store is dropped: about 32
/// bytes per byte of lexed source. Reusing one store forever let a worker that
/// repeatedly parsed a 2.5 MB C# file grow that registry until a 40 GiB
/// reallocation aborted the process (issue #16067), and keeping a 4 MiB budget
/// per worker thread let PHP/wasm workloads pin 128 MiB across every Tokio/FS
/// worker thread indefinitely. Pooling at most [`MAX_POOLED_WASM_PARSERS`]
/// stores with a 512 KiB budget bounds each store to roughly 16 MiB plus one
/// parse, and [`release_idle_wasm_parsers`] drops them once native work goes
/// quiet.
#[cfg(feature = "wasm")]
const WASM_STORE_BYTE_BUDGET: usize = 512 << 10;

/// Maximum idle wasm parsers kept across threads for burst reuse.
#[cfg(feature = "wasm")]
const MAX_POOLED_WASM_PARSERS: usize = 2;

/// A wasm-capable parser and the source bytes its store has parsed so far.
#[cfg(feature = "wasm")]
struct WasmParser {
	parser:       Parser,
	parsed:       usize,
	last_used_ms: u64,
}

#[cfg(feature = "wasm")]
static WASM_PARSERS: Mutex<Vec<WasmParser>> = Mutex::new(Vec::new());

/// Dynamically loaded wasm grammars tracked for idle eviction.
#[cfg(feature = "wasm")]
static LOADED_WASM_GRAMMARS: Mutex<Vec<&'static WasmGrammar>> = Mutex::new(Vec::new());

/// Drops every idle pooled wasm parser and dynamically loaded wasm grammar
/// unconditionally.
///
/// Registered test stand-ins stay intact while dynamically loaded modules,
/// wasmtime stores, and native copies of wasm parse tables are returned to the
/// OS. Returns `true` when at least one store or grammar was dropped.
#[cfg(feature = "wasm")]
pub fn release_idle_wasm_parsers() -> bool {
	release_idle_wasm_parsers_with_ttl(Duration::ZERO, Duration::ZERO).0
}

/// Tiered idle eviction for wasm parsers (cheap stores, shorter TTL) and
/// compiled wasm grammars (expensive Cranelift JIT modules, longer TTL).
///
/// Leaves any pooled parser untouched for less than `parser_ttl` and any
/// loaded grammar untouched for less than `grammar_ttl` resident so ordinary
/// model waits never trigger wasm recompilation. Returns `(released_any,
/// next_expiry)`.
#[cfg(feature = "wasm")]
pub fn release_idle_wasm_parsers_with_ttl(
	parser_ttl: Duration,
	grammar_ttl: Duration,
) -> (bool, Option<Duration>) {
	let now = monotonic_now_ms();
	let parser_ttl_ms = u64::try_from(parser_ttl.as_millis()).unwrap_or(u64::MAX);
	let grammar_ttl_ms = u64::try_from(grammar_ttl.as_millis()).unwrap_or(u64::MAX);
	let mut next_expiry_ms: Option<u64> = None;
	let mut record_expiry = |remaining: u64| {
		next_expiry_ms = Some(next_expiry_ms.map_or(remaining, |cur| cur.min(remaining)));
	};

	let (dropped_parsers, dropped_languages) = {
		let _load_guard = LOAD_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
		let mut parsers = Vec::new();
		{
			let mut pool = WASM_PARSERS.lock().unwrap_or_else(PoisonError::into_inner);
			let mut kept = Vec::with_capacity(pool.len());
			for parser in pool.drain(..) {
				let age = now.saturating_sub(parser.last_used_ms);
				if age >= parser_ttl_ms {
					parsers.push(parser);
				} else {
					record_expiry(parser_ttl_ms - age);
					kept.push(parser);
				}
			}
			*pool = kept;
		}
		let mut languages = Vec::new();
		{
			let mut loaded = LOADED_WASM_GRAMMARS
				.lock()
				.unwrap_or_else(PoisonError::into_inner);
			let mut kept = Vec::with_capacity(loaded.len());
			for grammar in loaded.drain(..) {
				if grammar.registered.load(Ordering::Acquire) {
					continue;
				}
				let last = grammar.last_used_ms.load(Ordering::Relaxed);
				if last == 0 {
					continue;
				}
				let age = now.saturating_sub(last);
				if age < grammar_ttl_ms {
					record_expiry(grammar_ttl_ms - age);
					kept.push(grammar);
					continue;
				}
				let mut slot = grammar
					.loaded
					.write()
					.unwrap_or_else(PoisonError::into_inner);
				let current_last = grammar.last_used_ms.load(Ordering::Relaxed);
				let current_age = monotonic_now_ms().saturating_sub(current_last);
				if current_last != 0 && current_age < grammar_ttl_ms {
					record_expiry(grammar_ttl_ms - current_age);
					kept.push(grammar);
					continue;
				}
				grammar.last_used_ms.store(0, Ordering::Relaxed);
				if let Some(language) = slot.take() {
					languages.push(language);
				}
			}
			*loaded = kept;
		}
		(parsers, languages)
	};
	let released = !dropped_parsers.is_empty() || !dropped_languages.is_empty();
	drop(dropped_parsers);
	drop(dropped_languages);
	(released, next_expiry_ms.map(Duration::from_millis))
}

/// No-op when compiled without wasm grammar support.
#[cfg(not(feature = "wasm"))]
pub const fn release_idle_wasm_parsers() -> bool {
	false
}

/// No-op when compiled without wasm grammar support.
#[cfg(not(feature = "wasm"))]
pub const fn release_idle_wasm_parsers_with_ttl(
	_parser_ttl: Duration,
	_grammar_ttl: Duration,
) -> (bool, Option<Duration>) {
	(false, None)
}

/// Sets the directory wasm grammars are read from (`<dir>/<file>`).
pub fn set_grammar_dir(dir: PathBuf) {
	*GRAMMAR_DIR.write().unwrap_or_else(PoisonError::into_inner) = Some(dir);
}

fn module_path(file: &str) -> Option<PathBuf> {
	let dir = GRAMMAR_DIR.read().unwrap_or_else(PoisonError::into_inner);
	Some(dir.as_ref()?.join(file)).filter(|path| path.is_file())
}

impl WasmGrammar {
	/// Describes a published module; the generated `wasm_grammars` table is
	/// built from these.
	pub const fn new(
		language: &'static str,
		symbol: &'static str,
		file: &'static str,
		sha256: &'static str,
		size: u64,
	) -> Self {
		Self {
			language,
			symbol,
			file,
			sha256,
			size,
			loaded: RwLock::new(None),
			registered: AtomicBool::new(false),
			last_used_ms: AtomicU64::new(0),
		}
	}

	/// Whether [`Self::load`] can succeed without a download.
	pub fn is_installed(&self) -> bool {
		let loaded = {
			let guard = self.loaded.read().unwrap_or_else(PoisonError::into_inner);
			guard.is_some()
		};
		loaded || module_path(self.file).is_some()
	}

	/// The grammar's language, loading the module on first use (or reloading
	/// lazily after idle eviction).
	///
	/// # Errors
	/// [`GrammarError::NotInstalled`] when no grammar directory is set or the
	/// module is not in it; [`GrammarError::Invalid`] when the module cannot be
	/// read or loaded.
	pub fn load(&'static self) -> Result<Language, GrammarError> {
		{
			let guard = self.loaded.read().unwrap_or_else(PoisonError::into_inner);
			if let Some(language) = guard.as_ref() {
				self
					.last_used_ms
					.store(monotonic_now_ms(), Ordering::Relaxed);
				return Ok(language.clone());
			}
		}
		#[cfg(test)]
		if let Some(language) = test_stand_in(self.language) {
			let mut guard = self.loaded.write().unwrap_or_else(PoisonError::into_inner);
			self.registered.store(true, Ordering::Release);
			return Ok(guard.get_or_insert(language).clone());
		}
		let _guard = LOAD_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
		{
			let guard = self.loaded.read().unwrap_or_else(PoisonError::into_inner);
			if let Some(language) = guard.as_ref() {
				self
					.last_used_ms
					.store(monotonic_now_ms(), Ordering::Relaxed);
				return Ok(language.clone());
			}
		}
		let path =
			module_path(self.file).ok_or(GrammarError::NotInstalled { language: self.language })?;
		let invalid = |reason: String| GrammarError::Invalid { language: self.language, reason };
		let bytes = std::fs::read(&path)
			.map_err(|err| invalid(format!("reading {}: {err}", path.display())))?;
		#[cfg(feature = "wasm")]
		{
			let mut store = WasmStore::new(&ENGINE).map_err(|err| invalid(err.to_string()))?;
			let language = store
				.load_language(self.symbol, &bytes)
				.map_err(|err| invalid(err.to_string()))?;
			let (chosen, discarded) = {
				let mut guard = self.loaded.write().unwrap_or_else(PoisonError::into_inner);
				if let Some(existing) = guard.as_ref() {
					self
						.last_used_ms
						.store(monotonic_now_ms(), Ordering::Relaxed);
					(existing.clone(), Some(language))
				} else {
					*guard = Some(language.clone());
					self
						.last_used_ms
						.store(monotonic_now_ms(), Ordering::Relaxed);
					(language, None)
				}
			};
			if discarded.is_some() {
				drop(discarded);
				return Ok(chosen);
			}
			{
				let mut tracked = LOADED_WASM_GRAMMARS
					.lock()
					.unwrap_or_else(PoisonError::into_inner);
				if !tracked.iter().any(|&existing| std::ptr::eq(existing, self)) {
					tracked.push(self);
				}
			}
			Ok(chosen)
		}
		#[cfg(not(feature = "wasm"))]
		{
			let _ = bytes;
			Err(invalid("omp-ast was built without its `wasm` feature".to_owned()))
		}
	}

	/// Uses `language` for this grammar instead of a downloaded module; tests
	/// register the natively compiled grammar crates this way. Returns `false`
	/// when the grammar was already loaded.
	pub fn register(&self, language: Language) -> bool {
		let _load_guard = LOAD_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
		let mut guard = self.loaded.write().unwrap_or_else(PoisonError::into_inner);
		if guard.is_some() {
			return false;
		}
		self.registered.store(true, Ordering::Release);
		*guard = Some(language);
		true
	}
}

/// Natively compiled grammar crates (dev-dependencies) standing in for the
/// wasm grammars this crate's tests parse, so they run without downloads.
#[cfg(test)]
fn test_stand_in(language: &str) -> Option<Language> {
	Some(match language {
		"emacs-lisp" => tree_sitter_elisp::LANGUAGE.into(),
		"fortran" => tree_sitter_fortran::LANGUAGE.into(),
		"ruby" => tree_sitter_ruby::LANGUAGE.into(),
		"swift" => tree_sitter_swift::LANGUAGE.into(),
		_ => return None,
	})
}

/// Parses `source` as `language`, using a pooled wasm-capable parser when
/// `language` is a wasm grammar.
///
/// `old_tree`, when given, must already carry a [`Tree::edit`] describing the
/// change from its source to `source`; tree-sitter then reuses its unchanged
/// subtrees.
///
/// # Errors
/// When the parser rejects `language` (incompatible ABI) or a wasm store cannot
/// be created.
pub fn parse(language: &Language, source: &str, old_tree: Option<&Tree>) -> Result<Option<Tree>> {
	#[cfg(feature = "wasm")]
	if language.is_wasm() {
		return parse_wasm(language, source, old_tree);
	}
	let mut parser = Parser::new();
	parser.set_language(language)?;
	Ok(parser.parse(source, old_tree))
}

#[cfg(feature = "wasm")]
fn parse_wasm(language: &Language, source: &str, old_tree: Option<&Tree>) -> Result<Option<Tree>> {
	let pooled = {
		let mut pool = WASM_PARSERS.lock().unwrap_or_else(PoisonError::into_inner);
		let mut found = None;
		while let Some(candidate) = pool.pop() {
			if candidate.parsed < WASM_STORE_BYTE_BUDGET {
				found = Some(candidate);
				break;
			}
		}
		found
	};
	let mut wasm = if let Some(wasm) = pooled {
		wasm
	} else {
		let mut parser = Parser::new();
		parser.set_wasm_store(WasmStore::new(&ENGINE).context("creating a wasm store")?)?;
		WasmParser { parser, parsed: 0, last_used_ms: monotonic_now_ms() }
	};
	wasm.parser.set_language(language)?;
	let tree = wasm.parser.parse(source, old_tree);
	wasm.parsed += source.len();
	wasm.last_used_ms = monotonic_now_ms();
	if wasm.parsed < WASM_STORE_BYTE_BUDGET {
		let mut pool = WASM_PARSERS.lock().unwrap_or_else(PoisonError::into_inner);
		if pool.len() < MAX_POOLED_WASM_PARSERS {
			pool.push(wasm);
		}
	}
	Ok(tree)
}

#[cfg(all(test, feature = "wasm"))]
mod tests {
	use ast_grep_core::{MatchStrictness, tree_sitter::LanguageExt};

	use super::*;
	use crate::{
		SupportLang,
		language::wasm_grammars::INI,
		ops,
		summary::{SummaryOptions, summarize_code},
	};

	/// `tree-sitter-ini` 1.4.0 as built by stencil-hq/wasm-grammars.
	const INI_WASM: &[u8] = include_bytes!("testdata/ini.wasm");
	const SOURCE: &str = "[core]\nname = pi\nmode = fast\n";

	fn summary_parsed() -> bool {
		summarize_code(SummaryOptions {
			code:               SOURCE.to_owned(),
			lang:               Some("ini".to_owned()),
			path:               None,
			min_body_lines:     None,
			min_comment_lines:  None,
			unfold_until_lines: None,
			unfold_limit_lines: None,
		})
		.expect("summary succeeds")
		.parsed
	}

	/// Serializes tests that inspect the process-global [`WASM_PARSERS`] pool so
	/// parallel execution under `cargo test` cannot race pool assertions.
	static TEST_POOL_LOCK: Mutex<()> = Mutex::new(());

	#[test]
	fn wasm_grammar_parses_once_its_module_is_installed() {
		let _guard = TEST_POOL_LOCK
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		let dir = std::env::temp_dir().join(format!("pi-ast-grammars-{}", std::process::id()));
		std::fs::create_dir_all(&dir).expect("create grammar dir");
		set_grammar_dir(dir.clone());

		assert!(!INI.is_installed());
		assert!(matches!(INI.load(), Err(GrammarError::NotInstalled { language: "ini" })));
		assert!(!summary_parsed(), "a missing grammar summarizes like an unsupported language");

		std::fs::write(dir.join(INI.file), INI_WASM).expect("install module");
		assert!(INI.is_installed());
		assert!(INI.load().expect("module loads").is_wasm());
		assert!(summary_parsed());

		// INI settings only parse inside a section, so the pattern brings one and
		// selects the setting.
		let pattern = ops::compile_pattern(
			"[any]\nmode = fast\n",
			Some("setting"),
			&MatchStrictness::Smart,
			SupportLang::Ini,
		)
		.expect("pattern compiles through the wasm grammar");
		let matches: Vec<String> = SupportLang::Ini
			.ast_grep(SOURCE)
			.root()
			.find_all(pattern)
			.map(|node| node.text().into_owned())
			.collect();
		assert_eq!(matches, ["mode = fast\n"]);

		// Idle release drops the dynamically loaded wasm language; parsing a
		// fresh snippet (missing `parse_cache`) reloads the grammar lazily from
		// disk.
		assert!(release_idle_wasm_parsers(), "idle release should drop loaded wasm grammar");
		assert!(!release_idle_wasm_parsers(), "second immediate release should be a no-op");
		let reloaded = summarize_code(SummaryOptions {
			code:               "[reload]\nkey = value\n".to_owned(),
			lang:               Some("ini".to_owned()),
			path:               None,
			min_body_lines:     None,
			min_comment_lines:  None,
			unfold_until_lines: None,
			unfold_limit_lines: None,
		})
		.expect("reloaded summary succeeds");
		assert!(reloaded.parsed, "wasm grammar should reload lazily after idle eviction");
		assert!(release_idle_wasm_parsers(), "reloaded wasm grammar should evict again");

		std::fs::remove_dir_all(dir).ok();
	}

	#[test]
	fn php_parses_natively_without_wasm_grammar() {
		assert!(SupportLang::Php.wasm_grammar().is_none(), "PHP should be natively linked");
		let summary = summarize_code(SummaryOptions {
			code:               "<?php\nnamespace App\\Billing;\nclass Processor {\n    public \
			                     function charge(int $a): int {\n        $x = $a + 1;\n        \
			                     return $x * 2;\n    }\n}\n"
				.to_owned(),
			lang:               Some("php".to_owned()),
			path:               None,
			min_body_lines:     Some(1),
			min_comment_lines:  None,
			unfold_until_lines: None,
			unfold_limit_lines: None,
		})
		.expect("native PHP summary succeeds");
		assert!(summary.parsed, "native PHP grammar must parse PHP code without a wasm dir");
		assert_eq!(summary.language.as_deref(), Some("php"));
		assert!(summary.elided, "native PHP summary should fold the method body");
	}

	#[test]
	fn registered_wasm_stand_in_survives_idle_eviction() {
		let _guard = TEST_POOL_LOCK
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		let stand_in: &'static WasmGrammar = Box::leak(Box::new(WasmGrammar::new(
			"test-registered",
			"test_registered",
			"nonexistent-test-registered.wasm",
			"0000",
			0,
		)));
		assert!(stand_in.register(tree_sitter_ruby::LANGUAGE.into()));
		assert!(!stand_in.register(tree_sitter_ruby::LANGUAGE.into()));
		let _ = release_idle_wasm_parsers();
		assert!(stand_in.is_installed(), "registered stand-in must survive idle eviction");
		assert!(stand_in.load().is_ok(), "registered stand-in must remain loadable after eviction");
	}

	#[test]
	fn tiered_ttl_keeps_warm_wasm_grammar_resident_while_dropping_parser_store() {
		let _guard = TEST_POOL_LOCK
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		let _ = release_idle_wasm_parsers();
		let dir = std::env::temp_dir().join(format!("pi-ast-ttl-{}", std::process::id()));
		std::fs::create_dir_all(&dir).expect("create grammar dir");
		let wasm_path = dir.join("test-ttl-ini.wasm");
		std::fs::write(&wasm_path, INI_WASM).expect("write wasm");
		set_grammar_dir(dir.clone());
		let grammar: &'static WasmGrammar = Box::leak(Box::new(WasmGrammar::new(
			"test-ttl-ini",
			INI.symbol,
			"test-ttl-ini.wasm",
			"0000",
			INI_WASM.len() as u64,
		)));

		let language = grammar.load().expect("load wasm grammar");
		let tree = parse(&language, SOURCE, None)
			.expect("parse runs")
			.expect("tree");
		assert!(!tree.root_node().has_error());

		// Short parser TTL drops the pooled WasmStore while the long grammar TTL
		// keeps the compiled WasmGrammar resident across ordinary model waits.
		let (released, next_expiry) =
			release_idle_wasm_parsers_with_ttl(Duration::ZERO, Duration::from_secs(120));
		assert!(released, "pooled parser store should drop at parser_ttl=0");
		assert!(next_expiry.is_some(), "warm grammar should schedule a future expiry");
		assert!(
			grammar
				.loaded
				.read()
				.unwrap_or_else(PoisonError::into_inner)
				.is_some(),
			"warm wasm grammar must stay loaded across short sweeps"
		);

		// Once grammar_ttl elapses, the compiled grammar evicts cleanly.
		let (released_all, next_after) =
			release_idle_wasm_parsers_with_ttl(Duration::ZERO, Duration::ZERO);
		assert!(released_all, "idle wasm grammar should evict once grammar_ttl elapses");
		assert!(next_after.is_none());
		assert!(
			grammar
				.loaded
				.read()
				.unwrap_or_else(PoisonError::into_inner)
				.is_none()
		);
		let _ = std::fs::remove_dir_all(&dir);
	}

	/// Languages instantiated in the pooled wasm store, read without replacing
	/// the store.
	fn wasm_store_language_count() -> usize {
		let mut pool = WASM_PARSERS.lock().unwrap_or_else(PoisonError::into_inner);
		let parser = &mut pool.last_mut().expect("parser kept").parser;
		let store = parser.take_wasm_store().expect("parser has a store");
		let count = store.language_count();
		parser.set_wasm_store(store).expect("store goes back");
		count
	}

	#[test]
	fn wasm_parser_retires_its_store_after_the_budget() {
		let _guard = TEST_POOL_LOCK
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		release_idle_wasm_parsers();
		let language = WasmStore::new(&ENGINE)
			.expect("create store")
			.load_language(INI.symbol, INI_WASM)
			.expect("module loads");
		let tree = parse(&language, SOURCE, None)
			.expect("parse runs")
			.expect("tree");
		assert!(!tree.root_node().has_error());
		assert_eq!(wasm_store_language_count(), 1);

		// Mark the current store with a second instance, then exhaust its budget.
		// The marker must stay alive: a dropped language no longer counts.
		let _marker = {
			let mut pool = WASM_PARSERS.lock().unwrap_or_else(PoisonError::into_inner);
			let wasm = pool.last_mut().expect("parser kept");
			let mut store = wasm.parser.take_wasm_store().expect("parser has a store");
			let marker = store
				.load_language(INI.symbol, INI_WASM)
				.expect("module loads");
			wasm.parser.set_wasm_store(store).expect("store goes back");
			wasm.parsed = WASM_STORE_BYTE_BUDGET;
			marker
		};
		assert_eq!(wasm_store_language_count(), 2);

		let tree = parse(&language, SOURCE, None)
			.expect("parse runs")
			.expect("tree");
		assert!(!tree.root_node().has_error(), "the replacement store runs the wasm grammar");
		assert_eq!(wasm_store_language_count(), 1, "the exhausted store was dropped, not reused");
		let parsed = WASM_PARSERS
			.lock()
			.unwrap_or_else(PoisonError::into_inner)
			.last()
			.expect("parser kept")
			.parsed;
		assert_eq!(parsed, SOURCE.len());

		assert!(release_idle_wasm_parsers(), "idle release drops pooled wasm parsers");
		assert!(!release_idle_wasm_parsers(), "second idle release is a no-op");
		let tree = parse(&language, SOURCE, None)
			.expect("parse runs after idle release")
			.expect("tree");
		assert!(!tree.root_node().has_error());
	}
}
