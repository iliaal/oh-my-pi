/**
 * Typed accessors over the compiled catalog-provider entries
 * (`rules/providers/<id>.kdl`): default model, env keys, discovery flags, and
 * authored seed rows. `provider-models/descriptors.ts` pairs these with the
 * per-provider model-manager factories; the generator bundles seed rows per
 * each entry's `bundle` policy.
 */
import type { Api, ModelSpec } from "../types";
import { getCompiledRules } from "./rules-loader";
import type { CompiledProvider, EndpointKind } from "./types";

const EMPTY: readonly ModelSpec<Api>[] = [];

/** Every catalog provider entry keyed by id (sorted). */
export function providerEntries(): Readonly<Record<string, CompiledProvider>> {
	return getCompiledRules().providers;
}

/** One provider's catalog entry, or `undefined` for ids without one. */
export function providerEntry(provider: string): CompiledProvider | undefined {
	return getCompiledRules().providers[provider];
}

/**
 * Provider ids declared as endpoint types (`endpoint-type` in
 * `providers/<id>.kdl`), keyed by id (sorted): the engines and gateways a
 * custom provider may name with models.yml `type`.
 */
export function endpointTypes(): Readonly<Record<string, EndpointKind>> {
	return getCompiledRules().endpointTypes;
}

/** Engine names that share an endpoint type's wire, mapped to that type (`alias` under `endpoint-type`). */
export function endpointTypeAliases(): Readonly<Record<string, string>> {
	return getCompiledRules().endpointTypeAliases;
}

/**
 * The provider's own managed API base URL when its compiled entry declares
 * one (`base-url` node in `providers/<id>.kdl`). Consumers that honor the
 * declared override env resolve it against {@link providerBaseUrlEnv}.
 */
export function providerBaseUrl(provider: string): string | undefined {
	return providerEntry(provider)?.baseUrl;
}

/** The override env var declared on a provider's `base-url` node, if any. */
export function providerBaseUrlEnv(provider: string): string | undefined {
	return providerEntry(provider)?.baseUrlEnv;
}

/**
 * The authored seed rows for one provider (empty when it has none). Rows are
 * the compiled JSON verbatim; callers that mutate must copy.
 */
export function seedModels<TApi extends Api = Api>(provider: string): readonly ModelSpec<TApi>[] {
	// Compile-time validated JSON; the only untyped edge is `thinking`/`compat`
	// arriving as resolved-key records rather than the spec interfaces.
	return (getCompiledRules().providers[provider]?.seed?.models ?? EMPTY) as unknown as readonly ModelSpec<TApi>[];
}
