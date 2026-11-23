import * as fs from "node:fs";
import * as path from "node:path";
import rulesJsonAsset from "./rules.json" with { type: "file" };
import type { CompiledCompatRules } from "./types";

let cachedRules: CompiledCompatRules | undefined;
let cachedMaterializationTag: string | undefined;

function readRawRulesText(asset: string): string {
	const resolved = path.isAbsolute(asset) ? asset : path.resolve(import.meta.dir, asset);
	if (resolved.endsWith(".zst")) {
		return Bun.zstdDecompressSync(fs.readFileSync(resolved)).toString("utf8");
	}
	return fs.readFileSync(resolved, "utf8");
}

function loadCompiledRules(): CompiledCompatRules {
	const asset: unknown = rulesJsonAsset;
	let parsed: CompiledCompatRules;
	if (typeof asset === "string") {
		const raw = readRawRulesText(asset);
		parsed = JSON.parse(raw) as CompiledCompatRules;
		if (cachedMaterializationTag === undefined) {
			const canonical = raw.endsWith("\n") ? raw.trimEnd() : raw;
			cachedMaterializationTag = `rules-${parsed.version}-${Bun.hash(canonical).toString(36)}`;
		}
	} else {
		parsed = asset as CompiledCompatRules;
		if (cachedMaterializationTag === undefined) {
			cachedMaterializationTag = `rules-${parsed.version}-${Bun.hash(JSON.stringify(parsed)).toString(36)}`;
		}
	}
	cachedRules = parsed;
	return parsed;
}

/** Lazily load and parse the compiled compat rule tree (`rules.json`). */
export function getCompiledRules(): CompiledCompatRules {
	return cachedRules ?? loadCompiledRules();
}

/**
 * Stable `rules-<version>-<hash>` tag for SQLite model-cache materialization
 * keying. Memoized permanently (~25 bytes) so idle cache clears never force
 * reparsing `rules.json` on warm cache reads.
 */
export function getRulesMaterializationTag(): string {
	if (cachedMaterializationTag === undefined) {
		loadCompiledRules();
	}
	return cachedMaterializationTag!;
}

/** Release the parsed compiled-rules object graph so JSC can reclaim it while idle. */
export function clearRulesIdleCache(): void {
	cachedRules = undefined;
}
