// Which kind of credential a verified token or principal is. Session tokens come from a sign-in; OAuth tokens
// and API keys only act for the user inside one church, so they never manage the account behind them.

export type CredentialType = "session" | "oauth" | "apiKey";

export interface CredentialClaims {
  tokenType?: unknown;
  scopes?: unknown;
  churchId?: unknown;
  permissions?: unknown;
  iat?: unknown;
  exp?: unknown;
}

// Church tokens carried no tokenType before 2026-12. First-party ones always lasted exactly two days; OAuth access
// tokens lasted 7 days (15 minutes for delegated admin). The last of them expires a week after the claim ships.
const UNTYPED_SESSION_SECONDS = 2 * 24 * 60 * 60;

export function credentialType(claims: CredentialClaims | undefined | null): CredentialType {
  if (claims?.tokenType !== undefined) return claims.tokenType === "session" || claims.tokenType === "apiKey" ? claims.tokenType : "oauth";
  // Plain user tokens (sign-in, SSO handoff, impersonation) name no church. OAuth never issued one.
  if (claims?.churchId === undefined && claims?.permissions === undefined) return "session";
  return Number(claims.exp) - Number(claims.iat) === UNTYPED_SESSION_SECONDS ? "session" : "oauth";
}

type ContextWithUser = { user?: { details?: unknown } | null } | undefined;

const claimsOf = (context: ContextWithUser) => context?.user?.details as CredentialClaims | undefined;

/** True when the caller used an OAuth token or API key rather than their own sign-in. */
export function isDelegated(context: ContextWithUser): boolean {
  return credentialType(claimsOf(context)) !== "session";
}

/** The scopes limiting the caller: [] when unlimited, undefined when the credential does not say. */
export function credentialScopes(context: ContextWithUser): string[] | undefined {
  if (!isDelegated(context)) return [];
  const scopes = claimsOf(context)?.scopes;
  return Array.isArray(scopes) ? scopes : undefined;
}

export const SESSION_REQUIRED = { errors: ["Sign in to your account to do this. Connected apps and API keys are not allowed."] };
