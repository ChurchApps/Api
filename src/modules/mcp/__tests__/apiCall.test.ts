import assert from "node:assert/strict";
import { before, describe, it, mock } from "node:test";
import type express from "express";

mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: {} } });

const { dispatch, setExpressApp } = await import("../internalDispatch.js");
const { makeApiCallHandler } = await import("../tools/apiCall.js");
const { LoginRateLimiter } = await import("../../membership/helpers/LoginRateLimiter.js");

describe("MCP api_call", () => {
  let seenIp = "";
  before(() => {
    setExpressApp(((req: express.Request, res: express.Response) => {
      seenIp = LoginRateLimiter.getClientIp(req);
      res.json({ ok: true });
    }) as express.Application);
  });

  it("carries the outer caller's ip into the dispatched request", async () => {
    await dispatch({ method: "GET", path: "/membership/people", clientIp: "203.0.113.9" });
    assert.equal(seenIp, "203.0.113.9");
  });

  it("forwards the session ip from the tool handler", async () => {
    const handler = makeApiCallHandler(() => "Bearer x", () => "198.51.100.4");
    await handler({ method: "GET", path: "/membership/people" });
    assert.equal(seenIp, "198.51.100.4");
  });

  for (const path of [
    "/membership/users/login", "/membership/users/verifyCode", "/membership/users/forgot", "/membership/users/requestLoginCode", "/membership/users/loginWithCode", "/membership/users/register", "/mcp", "/x/../membership/users/login", "/./membership/users/login", "//membership/users/login", "/x\\..\\membership/users/login"
  ]) {
    it(`refuses credential endpoint ${path}`, async () => {
      seenIp = "untouched";
      const handler = makeApiCallHandler(() => "Bearer x", () => "198.51.100.4");
      const result = await handler({ method: "POST", path });
      assert.equal(result.isError, true);
      assert.equal(seenIp, "untouched");
    });
  }

  for (const path of ["/membership/users/mfa/status", "/membership/users/mfa/setup", "/membership/users/mfa/enable", "/membership/users/mfa/disable", "/membership/users/mfa/reset/u1"]) {
    it(`refuses the two-factor endpoint ${path}`, async () => {
      seenIp = "untouched";
      const handler = makeApiCallHandler(() => "Bearer x", () => "198.51.100.4");
      const result = await handler({ method: "POST", path });
      assert.equal(result.isError, true);
      assert.equal(seenIp, "untouched");
    });
  }

  it("does not leak internal error messages", async () => {
    setExpressApp(((_req: express.Request, _res: express.Response): void => { throw new Error("secret db host 10.0.0.5"); }) as express.Application);
    const consoleError = mock.method(console, "error", () => {});
    const handler = makeApiCallHandler(() => "Bearer x");
    const result = await handler({ method: "GET", path: "/membership/people" });
    assert.ok(!result.content[0].text.includes("10.0.0.5"));
    consoleError.mock.restore();
  });
});
