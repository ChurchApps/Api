import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";

mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "https://api.example/membership", b1AdminRoot: "https://admin.example" } } });
mock.module("../McpServer.js", { exports: { buildMcpServer: mock.fn() } });
mock.module("../../membership/helpers/LoginRateLimiter.js", { exports: { LoginRateLimiter: { getClientIp: () => "127.0.0.1" } } });

const { authorizationServerMetadata, protectedResourceMetadata } = await import("../OAuthMetadata.js");
const { McpController } = await import("../McpController.js");

describe("MCP OAuth discovery", () => {
  it("publishes protected resource metadata for /mcp pointing at the B1 authorization server", () => {
    const meta = protectedResourceMetadata();
    assert.equal(meta.resource, "https://api.example/mcp");
    assert.deepEqual(meta.authorization_servers, ["https://api.example"]);
    assert.ok(meta.scopes_supported.includes("people:read"));
  });

  it("publishes authorization server metadata with B1Admin consent, registration and S256 PKCE", () => {
    const meta = authorizationServerMetadata();
    assert.equal(meta.issuer, "https://api.example");
    assert.equal(meta.authorization_endpoint, "https://admin.example/oauth");
    assert.equal(meta.token_endpoint, "https://api.example/membership/oauth/token");
    assert.equal(meta.registration_endpoint, "https://api.example/membership/oauth/register");
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
  });

  it("answers an unauthenticated /mcp call with a WWW-Authenticate header naming the resource metadata", async () => {
    const controller = new McpController();
    Object.assign(controller, { httpContext: { user: { details: {} } } });
    const headers: Record<string, string> = {};
    const status = mock.fn(() => res as express.Response);
    const res: Partial<express.Response> = {
      setHeader: (k: string, v: string) => { headers[k] = v; return res as express.Response; },
      status,
      json: mock.fn(() => res as express.Response)
    };
    await controller.handle({ headers: {} } as express.Request, res as express.Response);
    assertCalledWith(status, 401);
    assert.equal(headers["WWW-Authenticate"], 'Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource"');
  });
});
