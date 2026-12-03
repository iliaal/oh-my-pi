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

/** When login pickers start offering `provider` (`listed-from "<instant>"`, Unix ms), if declared. */
export function providerListedFrom(provider: string): number | undefined {
	return authPolicyFor(provider)?.listedFrom;
}

/** Whether `provider`'s logins hinge on a key only this machine holds (`device-bound #true`), so no auth broker stores them. */
export function providerDeviceBound(provider: string): boolean {
	return authPolicyFor(provider)?.deviceBound === true;
}

/** The account risk a new login must accept first (`login-warning "<text>"`), if declared. */
export function providerLoginWarning(provider: string): string | undefined {
	return getAuthState().byId[provider]?.loginWarning;
}

/** What surfaces call `provider` once an account is linked (`connected-name "<text>"`), if declared. */
export function providerConnectedName(provider: string): string | undefined {
	return authPolicyFor(provider)?.connectedName;
}

/** The provider whose brand logo `provider` shows (`logo "<id>"`), if it borrows one. */
export function providerLogo(provider: string): string | undefined {
	return authPolicyFor(provider)?.logo;
}

/** The transcript line shown when a session starts using a `provider` model (`active-notice "<text>"`), if declared. */
export function providerActiveNotice(provider: string): string | undefined {
	return authPolicyFor(provider)?.activeNotice;
}

/** The notice shown once after a successful `provider` sign-in (`login-notice "<text>"`), if declared. */
export function providerLoginNotice(provider: string): string | undefined {
	return authPolicyFor(provider)?.loginNotice;
}

/** Where the user turns `provider`'s access on or off at the host (`manage-url "<url>"`), if declared. */
export function providerManageUrl(provider: string): string | undefined {
	return authPolicyFor(provider)?.manageUrl;
}

/** The OAuth scope `provider` logins must hold to serve requests (`required-scope "<scope>"`), if declared. */
export function providerRequiredScope(provider: string): string | undefined {
	return authPolicyFor(provider)?.requiredScope;
}

/**
 * Whether a `provider` login granted `scope` leaves the provider off: it
 * declares a `required-scope` the grant lacks. An unknown grant (`scope`
 * undefined) is not off.
 */
export function providerAccessOff(provider: string, scope: string | undefined): boolean {
	const required = providerRequiredScope(provider);
	return required !== undefined && scope !== undefined && !scope.split(" ").includes(required);
}
