/**
 * Typed accessors over the compiled auth stratum (`rules/auth/*.kdl`): per
 * provider display metadata, env-var fallbacks and the declarative login /
 * refresh flow that `@oh-my-pi/pi-ai`'s registry engines interpret.
 */
import { getCompiledRules } from "./rules-loader";
import type { CompiledAuthProvider } from "./types";

interface AuthState {
	providers: readonly CompiledAuthProvider[];
	byId: Record<string, CompiledAuthProvider>;
}

let authState: AuthState | undefined;

function getAuthState(): AuthState {
	if (authState === undefined) {
		const providers = getCompiledRules().auth.providers as readonly CompiledAuthProvider[];
		const byId: Record<string, CompiledAuthProvider> = Object.fromEntries(providers.map(p => [p.id, p]));
		authState = { providers, byId };
	}
	return authState;
}

/** Release cached auth-provider index while idle. */
export function clearAuthIdleCaches(): void {
	authState = undefined;
}

/** Every compiled auth provider in `/login` display order. */
export function authProviders(): readonly CompiledAuthProvider[] {
	return getAuthState().providers;
}

/** The compiled auth policy for one provider id, if declared. */
export function authPolicyFor(provider: string): CompiledAuthProvider | undefined {
	return getAuthState().byId[provider];
}

/** Why `provider` is turned off (`disabled "<reason>"`): it offers no login and no credential reaches it. */
export function providerDisabledReason(provider: string): string | undefined {
	return getAuthState().byId[provider]?.disabled;
}

/** The account risk a new login must accept first (`login-warning "<text>"`), if declared. */
export function providerLoginWarning(provider: string): string | undefined {
	return getAuthState().byId[provider]?.loginWarning;
}

/** Every hook name referenced anywhere in the auth stratum, for registry completeness checks. */
export function authHookNames(): Record<string, string[]> {
	const names: Record<string, string[]> = {};
	const add = (kind: string, name: string | undefined) => {
		if (!name) return;
		(names[kind] ??= []).push(name);
	};
	for (const p of getAuthState().providers) {
		if (p.env && "hook" in p.env) add("env", p.env.hook);
		const login = p.login;
		if (login?.kind === "custom") add("login", login.hook);
		if (login?.kind === "api-key" && login.validate?.kind === "models-endpoint") {
			add("headers", login.validate.headersHook);
		}
		if (login?.kind === "oauth-code") {
			add("after-exchange", login.afterExchange);
			add("value", login.clientId?.hook);
			add("value", login.authorizeUrl.hook);
			add("value", login.token.url.hook);
		}
		if (login?.kind === "device-code") {
			add("after-exchange", login.afterExchange);
			add("headers", login.headersHook);
			add("value", login.clientId.hook);
			add("value", login.baseUrl?.hook);
			add("value", login.device.url.hook);
			add("value", login.token.url.hook);
		}
		const refresh = p.refresh;
		if (refresh?.kind === "hook") add("refresh", refresh.hook);
		if (refresh?.kind === "request") {
			add("after-exchange", refresh.afterRefresh);
			add("headers", refresh.headersHook);
			add("value", refresh.token.url.hook);
		}
	}
	return names;
}
