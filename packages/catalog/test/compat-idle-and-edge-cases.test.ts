/**
 * Regression suite for lazy `rules.json` loading, idle cache eviction, KDL
 * priority bounds, Unicode model-id normalization, and catalog parity.
 */
import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { authPolicyFor } from "../src/compat/auth";
import { apiRouteFor } from "../src/compat/behavior";
import { resolveCascade, resolveCascadeRules, setRuntimeProviderRule } from "../src/compat/cascade";
import { reviewedCollapseTable } from "../src/compat/collapse";
import { providerEntry } from "../src/compat/providers";
import rules from "../src/compat/rules.json";
import { getRulesMaterializationTag } from "../src/compat/rules-loader";
import { classifyModel } from "../src/compat/taxonomy";
import type { CompiledCascade } from "../src/compat/types";
import { clearCatalogIdleCaches } from "../src/idle-cache";
import { getBundledModel, getBundledModels, getBundledProviders } from "../src/models";

describe("catalog lazy rules, idle eviction, and KDL edge cases", () => {
	it("preserves compiler-accepted KDL priorities above i32::MAX (2147483648)", () => {
		const cascade: CompiledCascade = {
			rules: [
				{
					source: "test:low",
					providers: ["openai"],
					priority: 2_147_483_647,
					catalog: { priority: 10 },
				},
				{
					source: "test:high",
					providers: ["openai"],
					priority: 2_147_483_648,
					catalog: { priority: 99 },
				},
			],
		};
		const resolved = resolveCascadeRules(cascade, {
			provider: "openai",
			api: "openai-responses",
			class: "openai",
			model: "gpt-5.2",
			reasoning: true,
		});
		expect(resolved.catalog.priority).toBe(99);
	});

	it("normalizes Unicode whitespace including leading U+FEFF during model classification", () => {
		const plain = classifyModel("openai", "gpt-5.2");
		const withBom = classifyModel("openai", "\uFEFFgpt-5.2");
		const withNbsp = classifyModel("openai", "\u00A0gpt-5.2\uFEFF");
		expect(withBom).toEqual(plain);
		expect(withNbsp).toEqual(plain);
		expect(withBom.class).toBe("openai");
	});

	it("matches the canonical rules.json materialization hash and keeps it stable across idle eviction", () => {
		const expected = `rules-${rules.version}-${Bun.hash(JSON.stringify(rules)).toString(36)}`;
		expect(getRulesMaterializationTag()).toBe(expected);
		clearCatalogIdleCaches();
		expect(getRulesMaterializationTag()).toBe(expected);
	});

	it("reloads rules and bundled models transparently with identical results after idle eviction", () => {
		const provider = "anthropic";
		const sampleId = "claude-opus-4-6";
		const beforeClassify = classifyModel(provider, sampleId);
		const beforeCascade = resolveCascade({
			provider,
			api: "anthropic-messages",
			class: beforeClassify.class,
			family: beforeClassify.family,
			revision: beforeClassify.revision,
			model: sampleId,
			reasoning: true,
		});
		const beforeAuth = authPolicyFor(provider);
		const beforeProvider = providerEntry(provider);
		const beforeCollapse = reviewedCollapseTable("cursor");
		const beforeRoute = apiRouteFor("openai", "gpt-5.2");
		const beforeBundled = getBundledModel("openai", "gpt-5.2");

		setRuntimeProviderRule("test-idle-runtime-rule", { "prompt-perturbation": true });
		try {
			clearCatalogIdleCaches();

			expect(classifyModel(provider, sampleId)).toEqual(beforeClassify);
			expect(
				resolveCascade({
					provider,
					api: "anthropic-messages",
					class: beforeClassify.class,
					family: beforeClassify.family,
					revision: beforeClassify.revision,
					model: sampleId,
					reasoning: true,
				}),
			).toEqual(beforeCascade);
			// Runtime provider rules registered before idle eviction must survive.
			const runtimeResolved = resolveCascade({
				provider: "test-idle-runtime-rule",
				api: "openai-completions",
				class: "unknown",
				model: "custom-model",
				reasoning: false,
			});
			expect(runtimeResolved.catalog.promptPerturbation).toBe(true);
			expect(authPolicyFor(provider)).toEqual(beforeAuth);
			expect(providerEntry(provider)).toEqual(beforeProvider);
			expect(reviewedCollapseTable("cursor")?.families.length).toBe(beforeCollapse?.families.length);
			expect(apiRouteFor("openai", "gpt-5.2")).toEqual(beforeRoute);
			expect(getBundledModel("openai", "gpt-5.2")).toEqual(beforeBundled);
		} finally {
			setRuntimeProviderRule("test-idle-runtime-rule", undefined);
		}
	});

	it("keeps warm catalog-wide buildModel passes fast with memoization intact", () => {
		const providers = getBundledProviders();
		let count = 0;
		for (const provider of providers) {
			for (const model of getBundledModels(provider)) {
				count++;
				buildModel({
					id: model.id,
					name: model.name,
					api: model.api,
					provider: model.provider,
					baseUrl: model.baseUrl,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
				});
			}
		}
		expect(count).toBeGreaterThan(5000);
		const started = performance.now();
		for (const provider of providers) {
			for (const model of getBundledModels(provider)) {
				classifyModel(provider, model.id);
			}
		}
		const elapsedMs = performance.now() - started;
		// Pure-TS memoized lookup across >5k models should stay well under 250ms even on loaded hosts.
		expect(elapsedMs).toBeLessThan(250);
	});
});
