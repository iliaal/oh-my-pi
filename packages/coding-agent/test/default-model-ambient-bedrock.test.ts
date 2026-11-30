import { expect, test } from "bun:test";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { pickDefaultAvailableModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

const aws = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BEARER_TOKEN_BEDROCK"] as const;
const ambientAws = [
	"AWS_BEDROCK_SKIP_AUTH",
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_EC2_METADATA_DISABLED",
] as const;

test.each([
	["no credentials", [undefined, undefined, undefined], "anthropic", false],
	["ambient AWS source", ["test-ambient-access", "test-ambient-secret", undefined], "anthropic", false],
	["Bedrock bearer token", [undefined, undefined, "test-bedrock-token"], "amazon-bedrock", true],
] as const)("picks the provider that can authenticate (#9967; %s)", async (scenario, values, provider, concrete) => {
	using dir = TempDir.createSync("@omp-ambient-bedrock-");
	const auth = createInMemoryAuthStorage();
	const saved = new Map([...aws, ...ambientAws].map(key => [key, process.env[key]]));
	try {
		for (const key of ambientAws) restoreEnvValue(key, undefined);
		for (const [index, key] of aws.entries()) restoreEnvValue(key, values[index]);
		restoreEnvValue("AWS_SHARED_CREDENTIALS_FILE", dir.join("credentials"));
		restoreEnvValue("AWS_CONFIG_FILE", dir.join("config"));
		restoreEnvValue("AWS_EC2_METADATA_DISABLED", "true");
		await auth.credentials.set("anthropic", [{ type: "api_key", key: "test-anthropic-key" }]);
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const models = registry
			.getAvailable()
			.filter(model => model.provider === "amazon-bedrock" || model.provider === "anthropic");
		expect(auth.keys.source("amazon-bedrock") !== undefined).toBe(scenario !== "no credentials");
		expect(registry.hasConcreteAuth("anthropic")).toBe(true);
		if (scenario === "ambient AWS source") {
			// Without the auth hint, catalog order would pick the unusable Bedrock default.
			expect(pickDefaultAvailableModel(models)?.provider).toBe("amazon-bedrock");
		}
		expect(registry.hasConcreteAuth("amazon-bedrock")).toBe(concrete);
		const picked = pickDefaultAvailableModel(models, id => registry.hasConcreteAuth(id));
		expect(picked).toMatchObject({ provider, id: DEFAULT_MODEL_PER_PROVIDER[provider] });
	} finally {
		auth.close();
		for (const [key, value] of saved) restoreEnvValue(key, value);
	}
});
