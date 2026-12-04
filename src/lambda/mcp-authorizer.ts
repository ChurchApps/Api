import jwt from "jsonwebtoken";

// TOKEN authorizer on the REST API's /mcp route. It exists so an unauthenticated /mcp call gets a 401 from API Gateway
// itself: the UNAUTHORIZED gateway response carries the WWW-Authenticate header that OAuth-capable MCP clients
// (claude.ai, ChatGPT) need, while a 401 from Lambda would have that header renamed to x-amzn-remapped-www-authenticate.
// This is a cheap pre-check only; Express still does the real authentication and permission checks.
// API Gateway itself rejects requests with no Authorization header before this runs.

export interface TokenAuthorizerEvent {
  type?: string;
  authorizationToken?: string;
  methodArn: string;
}

export interface AuthorizerPolicy {
  principalId: string;
  policyDocument: { Version: string; Statement: { Action: string; Effect: string; Resource: string }[] };
}

// API Gateway maps exactly this error message to a 401 UNAUTHORIZED gateway response.
const UNAUTHORIZED = "Unauthorized";

const allow = (methodArn: string): AuthorizerPolicy => ({
  principalId: "mcp",
  policyDocument: { Version: "2012-10-17", Statement: [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: methodArn }] }
});

export const isPlausiblyAuthorized = (authorizationToken: string | undefined, secret: string): boolean => {
  const [scheme, token] = (authorizationToken || "").trim().split(/\s+/);
  if (!scheme || scheme.toLowerCase() !== "bearer" || !token) return false;
  // API keys are checked against the database in Express, which can still reject a revoked key (without the header,
  // which API-key clients don't need).
  if (token.startsWith("cak_")) return true;
  // Without the secret this check can't tell good tokens from bad, so it defers to Express rather than lock everyone out.
  if (!secret) return true;
  try {
    jwt.verify(token, secret, { algorithms: ["HS256"] });
    return true;
  } catch {
    return false;
  }
};

export const handleMcpAuthorizer = async (event: TokenAuthorizerEvent): Promise<AuthorizerPolicy> => {
  if (!isPlausiblyAuthorized(event.authorizationToken, process.env.JWT_SECRET || "")) throw new Error(UNAUTHORIZED);
  return allow(event.methodArn);
};
