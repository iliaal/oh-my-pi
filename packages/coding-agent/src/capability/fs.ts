import * as fs from "node:fs";
import * as path from "node:path";

const MAX_CONTENT_CACHE_ENTRIES = 512;
const MAX_CONTENT_CACHE_CHARS = 8 * 1024 * 1024;
const MAX_SINGLE_CACHED_FILE_CHARS = 1024 * 1024;
const MAX_DIR_CACHE_ENTRIES = 512;

const contentCache = new Map<string, string | null>();
const dirCache = new Map<string, fs.Dirent[]>();
let contentCacheChars = 0;

function contentEntryChars(value: string | null): number {
	return value ? value.length : 0;
}

function deleteContentEntry(abs: string): void {
	const existing = contentCache.get(abs);
	if (existing === undefined) return;
	contentCacheChars -= contentEntryChars(existing);
	contentCache.delete(abs);
}

function setContentEntry(abs: string, value: string | null): void {
	const chars = contentEntryChars(value);
	if (chars > MAX_SINGLE_CACHED_FILE_CHARS) {
		deleteContentEntry(abs);
		return;
	}
	deleteContentEntry(abs);
	while (
		contentCache.size > 0 &&
		(contentCache.size >= MAX_CONTENT_CACHE_ENTRIES || contentCacheChars + chars > MAX_CONTENT_CACHE_CHARS)
	) {
		const oldest = contentCache.keys().next().value;
		if (oldest === undefined) break;
		deleteContentEntry(oldest);
	}
	contentCache.set(abs, value);
	contentCacheChars += chars;
}

function setDirEntry(abs: string, value: fs.Dirent[]): void {
	dirCache.delete(abs);
	while (dirCache.size >= MAX_DIR_CACHE_ENTRIES) {
		const oldest = dirCache.keys().next().value;
		if (oldest === undefined) break;
		dirCache.delete(oldest);
	}
	dirCache.set(abs, value);
}

function resolvePath(filePath: string): string {
	return path.resolve(filePath);
}

/** Read discovery files through a cache scoped to one scan. */
export function createFileReader(): (filePath: string) => Promise<string | null> {
	const cache = new Map<string, string | null>();
	return filePath => readFileWithCache(filePath, cache);
}

/** Read a discovery file through the process-local content cache. */
export function readFile(filePath: string): Promise<string | null> {
	return readFileWithCache(filePath, contentCache);
}

async function readFileWithCache(filePath: string, cache: Map<string, string | null>): Promise<string | null> {
	const abs = resolvePath(filePath);
	const sharedCache = cache === contentCache;
	const cached = cache.get(abs);
	if (cached !== undefined) {
		if (sharedCache) {
			cache.delete(abs);
			cache.set(abs, cached);
		}
		return cached;
	}

	let content: string | null = null;
	try {
		// Gate on the file type first: discovery scans foreign config dirs
		// (`.claude`, `.codex`, project trees), and reading a FIFO/socket/char
		// device with `.text()` blocks until EOF — i.e. forever — hanging
		// startup with zero output. `stat` follows symlinks, so symlinked
		// context files (CLAUDE.md -> AGENTS.md) still resolve.
		const stats = await fs.promises.stat(abs);
		if (stats.isFile()) content = await Bun.file(abs).text();
	} catch {
		// The file can disappear between stat and read.
	}
	if (sharedCache) {
		setContentEntry(abs, content);
	} else {
		cache.set(abs, content);
	}
	return content;
}

export async function readDirEntries(dirPath: string): Promise<fs.Dirent[]> {
	const abs = resolvePath(dirPath);
	if (dirCache.has(abs)) {
		const cached = dirCache.get(abs) ?? [];
		dirCache.delete(abs);
		dirCache.set(abs, cached);
		return cached;
	}

	try {
		const entries = await fs.promises.readdir(abs, { withFileTypes: true });
		setDirEntry(abs, entries);
		return entries;
	} catch {
		setDirEntry(abs, []);
		return [];
	}
}

export async function readDir(dirPath: string): Promise<string[]> {
	const entries = await readDirEntries(dirPath);
	return entries.map(entry => entry.name);
}

export async function walkUp(
	startDir: string,
	name: string,
	opts: { file?: boolean; dir?: boolean } = {},
): Promise<string | null> {
	const { file = true, dir = true } = opts;
	let current = resolvePath(startDir);

	while (true) {
		const entries = await readDirEntries(current);
		const entry = entries.find(e => e.name === name);
		if (entry) {
			if (file && entry.isFile()) return path.join(current, name);
			if (dir && entry.isDirectory()) return path.join(current, name);
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Walk up from startDir looking for a `.git` entry (file or directory).
 * Returns the directory containing `.git` (the repo root), or null if not in a git repo.
 * Results are based on the cached readDirEntries, so repeated calls are cheap.
 */
export async function findRepoRoot(startDir: string): Promise<string | null> {
	let current = resolvePath(startDir);
	while (true) {
		const entries = await readDirEntries(current);
		if (entries.some(e => e.name === ".git")) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function cacheStats(): { content: number; dir: number } {
	return {
		content: contentCache.size,
		dir: dirCache.size,
	};
}

export function clearCache(): void {
	contentCache.clear();
	dirCache.clear();
	contentCacheChars = 0;
}

export function invalidate(filePath: string): void {
	const abs = resolvePath(filePath);
	deleteContentEntry(abs);
	dirCache.delete(abs);
	const parent = path.dirname(abs);
	if (parent !== abs) {
		dirCache.delete(parent);
	}
}
