import { clearAuthIdleCaches } from "./compat/auth";
import { clearCascadeIdleCaches } from "./compat/cascade";
import { clearCollapseIdleCaches } from "./compat/collapse";
import { clearRulesIdleCache } from "./compat/rules-loader";
import { clearTaxonomyIdleCaches } from "./compat/taxonomy";
import { clearModelCacheIdleCaches } from "./model-cache";
import { clearBundledModelsIdleCache } from "./models";

/**
 * Release lazily reloadable catalog data structures (parsed `rules.json` and
 * `models.json` ASTs, rule/override indexes, classification/cascade memos, and
 * SQLite payload memos) so JSC can reclaim their heap pages while idle.
 *
 * Runtime provider rules registered via `setRuntimeProviderRule`, dynamic
 * collapse aliases, and open SQLite handles are preserved.
 */
export function clearCatalogIdleCaches(): void {
	clearBundledModelsIdleCache();
	clearModelCacheIdleCaches();
	clearTaxonomyIdleCaches();
	clearCascadeIdleCaches();
	clearAuthIdleCaches();
	clearCollapseIdleCaches();
	clearRulesIdleCache();
}
