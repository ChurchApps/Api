import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const helpersMock = {
  MembershipStatusHelper: (await import("../../helpers/MembershipStatusHelper.js")).MembershipStatusHelper,
  Permissions: { settings: { edit: "settingsEdit" }, server: { admin: "serverAdmin" } },
  UniqueIdHelper: { shortId: () => "short", secret: () => "a".repeat(64) },
  UserHelper: { loadExpandedPermissions: mock.fn(async () => []) },
  PublicPersonRateLimiter: { allow: mock.fn(async () => true) },
  LoginRateLimiter: { getClientIp: () => "127.0.0.1" }
};
const authMock = { AuthenticatedUser: { getCombinedApiJwt: mock.fn((..._args: unknown[]): unknown => undefined) } };
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: helpersMock });
mock.module("../../auth/index.js", { exports: authMock });
mock.module("../../models/index.js", { exports: {} });
mock.module("../../repositories/index.js", {
  exports: {
    OAuthDeviceCodeRepo: { generateDeviceCode: () => "dc", generateUserCode: () => "uc" },
    OAuthRelaySessionRepo: { generateSessionCode: () => "sc" }
  }
});
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "https://api.example", b1AdminRoot: "https://admin.example", oauthAccessTokenSeconds: 10 } } });

mock.module("../../helpers/OAuthConnectionHelper.js", { exports: { toConnections: (rows: unknown) => rows } });

import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { OAuthClient, OAuthCode, OAuthDeviceCode, OAuthRelaySession, OAuthToken } from "../../models/index.js";
const { OAuthController } = await import("../OAuthController.js");

type JsonOut = { obj: Record<string, unknown> & { refresh_token?: string }; status: number };
// Client rows come back from MySQL with selfRegistered as a tinyint.
type ClientRow = Omit<OAuthClient, "selfRegistered"> & { selfRegistered?: number };
const req = (data: Partial<express.Request>) => data as express.Request;
const res = {} as express.Response;
const anon = (_req: express.Request, _res: express.Response, action: () => unknown) => action();
const authed = (au: Partial<AuthenticatedUser>) => (_req: express.Request, _res: express.Response, action: (au: AuthenticatedUser) => unknown) => action(au as AuthenticatedUser);

function oauthController(opts: { session?: OAuthRelaySession } = {}) {
  const repos = {
    oAuthRelaySession: {
      loadBySessionCode: mock.fn(async () => opts.session ?? null),
      save: mock.fn(async (s: OAuthRelaySession) => s),
      delete: mock.fn()
    }
  };
  const controller = new OAuthController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: anon,
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

function htmlRes() {
  let body = "";
  const res = {} as express.Response;
  const setHeader = mock.fn();
  res.setHeader = setHeader as unknown as express.Response["setHeader"];
  res.send = mock.fn((html: string) => { body = html; return res; }) as unknown as express.Response["send"];
  return { res, setHeader, getBody: () => body };
}

describe("OAuthController.createRelaySession", () => {
  const challenge = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOQR";

  it("stores an optional PKCE S256 challenge on the relay redirect and returns the clean URI", async () => {
    const { controller, repos } = oauthController();
    const result = await controller.createRelaySession(req({ body: { provider: "onedrive", codeChallenge: challenge } }), res) as JsonOut;
    assertCalledWithMatching(repos.oAuthRelaySession.save, {
      provider: "onedrive",
      redirectUri: `https://api.example/oauth/relay/callback\n${challenge}`,
      status: "pending"
    });
    assert.equal(result.obj.redirectUri, "https://api.example/oauth/relay/callback");
  });

  it("rejects a challenge that is not S256 and does not create a session", async () => {
    const { controller, repos } = oauthController();
    const result = await controller.createRelaySession(req({ body: { provider: "onedrive", codeChallenge: "not-a-challenge" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_request");
    assert.equal(repos.oAuthRelaySession.save.mock.callCount(), 0);
  });
});

describe("OAuthController.relayCallback", () => {
  it("does not return a script-shaped error query raw in HTML", async () => {
    const { controller } = oauthController();
    const { res, setHeader, getBody } = htmlRes();
    const payload = "<script>alert(1)</script>";
    await controller.relayCallback(req({ query: { error: payload } }), res);
    const html = getBody();
    assertCalledWith(setHeader, "Content-Type", "text/html");
    assert.ok(!html.includes(payload));
    assert.ok(!html.includes("<script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("Authorization Error"));
  });

  it("still shows a provider error code after escaping", async () => {
    const { controller } = oauthController();
    const { res, getBody } = htmlRes();
    await controller.relayCallback(req({ query: { error: "access_denied" } }), res);
    assert.ok(getBody().includes("access_denied"));
    assert.ok(getBody().includes("Authorization Error"));
  });

  it("completes a real relay callback and shows the success page", async () => {
    const session: OAuthRelaySession = { id: "s1", sessionCode: "abc", status: "pending" };
    const { controller, repos } = oauthController({ session });
    const { res, getBody } = htmlRes();
    await controller.relayCallback(req({ query: { code: "auth-code", state: "abc" } }), res);
    assertCalledWithMatching(repos.oAuthRelaySession.save, { authCode: "auth-code", status: "completed" });
    assert.ok(getBody().includes("Success!"));
    assert.ok(getBody().includes("Authorization complete"));
    assert.ok(!getBody().includes("<script>"));
  });
});

describe("OAuthController access token TTL", () => {
  it("device grant expires_in matches Environment.oauthAccessTokenSeconds", async () => {
    const { AuthenticatedUser } = authMock;
    AuthenticatedUser.getCombinedApiJwt.mock.mockImplementation(() => "jwt");

    const repos = {
      oAuthDeviceCode: {
        loadByDeviceCode: mock.fn(async () => ({
          id: "d1",
          clientId: "c1",
          status: "approved",
          userChurchId: "uc1",
          scopes: "plans",
          planTypeId: "pt1",
          expiresAt: new Date(Date.now() + 60_000)
        })),
        delete: mock.fn()
      },
      userChurch: { load: mock.fn(async () => ({ id: "uc1", userId: "u1", churchId: "ch1", personId: "p1" })) },
      user: { load: mock.fn(async () => ({ id: "u1", email: "a@b.c" })) },
      church: { loadById: mock.fn(async () => ({ id: "ch1", churchName: "Demo", subDomain: "demo" })) },
      person: { loadByIdsOnly: mock.fn(async () => [{ membershipStatus: "Member" }]) },
      groupMember: { loadForPeople: mock.fn(async () => []) },
      oAuthToken: { save: mock.fn(async (t: OAuthToken) => t) }
    };
    const controller = new OAuthController();
    let payload: Record<string, unknown>;
    Object.assign(controller, {
      repos,
      actionWrapperAnon: anon,
      json: (obj: Record<string, unknown>) => { payload = obj; return obj; }
    });

    await controller.token(req({ body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dc", client_id: "c1" } }), res);

    assert.equal(payload.expires_in, 10);
    assert.equal(payload.plan_type_id, "pt1");
    // toHaveBeenCalledWith(expect.anything(), expect.anything(), 10, expect.anything())
    const isAnything = (v: unknown) => v !== null && v !== undefined;
    assert.ok(AuthenticatedUser.getCombinedApiJwt.mock.calls.some(c => c.arguments.length === 4 && isAnything(c.arguments[0]) && isAnything(c.arguments[1]) && c.arguments[2] === 10 && isAnything(c.arguments[3])));
  });
});

describe("OAuthController relay + device code hardening", () => {
  it("does not overwrite an already-completed relay session", async () => {
    const session: OAuthRelaySession = { id: "s1", sessionCode: "abc", status: "completed", authCode: "victim-code" };
    const { controller, repos } = oauthController({ session });
    const { res, getBody } = htmlRes();
    await controller.relayCallback(req({ query: { code: "attacker-code", state: "abc" } }), res);
    assert.equal(repos.oAuthRelaySession.save.mock.callCount(), 0);
    assert.ok(!getBody().includes("Success!"));
  });

  function deviceController(dc: OAuthDeviceCode) {
    const repos = {
      oAuthDeviceCode: { loadByUserCode: mock.fn(async () => dc), save: mock.fn() },
      userChurch: { loadByUserId: mock.fn(async () => ({ id: "uc1" })) }
    };
    const controller = new OAuthController();
    Object.assign(controller, {
      repos,
      actionWrapper: authed({ id: "u1", churchId: "c1" }),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    return { controller, repos };
  }

  it("refuses to approve an expired device code", async () => {
    const { controller, repos } = deviceController({ id: "d1", status: "pending", expiresAt: new Date(Date.now() - 1000) });
    const result = await controller.approveDevice(req({ body: { user_code: "ABCD", church_id: "c1" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.oAuthDeviceCode.save.mock.callCount(), 0);
  });

  it("approves a live device code", async () => {
    const { controller, repos } = deviceController({ id: "d1", status: "pending", expiresAt: new Date(Date.now() + 60000) });
    await controller.approveDevice(req({ body: { user_code: "ABCD", church_id: "c1" } }), res);
    assertCalledWithMatching(repos.oAuthDeviceCode.save, { status: "approved", userChurchId: "uc1" });
  });

  it("ignores deny on an expired device code", async () => {
    const { controller, repos } = deviceController({ id: "d1", status: "pending", expiresAt: new Date(Date.now() - 1000) });
    const result = await controller.denyDevice(req({ body: { user_code: "ABCD" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.oAuthDeviceCode.save.mock.callCount(), 0);
  });
});

describe("OAuthController MCP connector sign-in (DCR + PKCE)", () => {
  // RFC 7636 Appendix B verifier/challenge pair.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  const claudeCallback = "https://claude.ai/api/mcp/auth_callback";
  const publicClient: ClientRow = { id: "cl1", clientId: "pub1", name: "Claude", clientSecret: null as string, redirectUris: claudeCallback, selfRegistered: 1 };

  const globalApis = [{ keyName: "MembershipApi", permissions: [{ contentType: "Server", contentId: "", action: "Admin" }] }];
  function mcpController(opts: { client?: ClientRow; code?: OAuthCode; admin?: boolean } = {}) {
    const repos = {
      rolePermission: { loadUserPermissionInChurch: mock.fn(async () => ({ apis: globalApis })) },
      oAuthClient: {
        loadByClientId: mock.fn(async () => opts.client ?? publicClient),
        loadByClientIdAndSecret: mock.fn(async () => null),
        save: mock.fn(async (c: OAuthClient) => ({ ...c, id: "new" }))
      },
      oAuthCode: {
        save: mock.fn(async (c: OAuthCode) => c),
        loadByCode: mock.fn(async () => opts.code ?? null),
        consume: mock.fn(async (_id: string) => true),
        delete: mock.fn()
      },
      userChurch: {
        loadByUserId: mock.fn(async () => ({ id: "uc1" })),
        load: mock.fn(async () => ({ id: "uc1", userId: "u1", churchId: "ch1", personId: "p1" }))
      },
      user: { load: mock.fn(async () => ({ id: "u1", email: "a@b.c" })) },
      church: { loadById: mock.fn(async () => ({ id: "ch1", name: "Grace", subDomain: "grace" })) },
      person: { loadByIdsOnly: mock.fn(async () => [{ membershipStatus: "Member" }]) },
      groupMember: { loadForPeople: mock.fn(async () => []) },
      oAuthToken: { save: mock.fn(async (t: OAuthToken) => t) }
    };
    const controller = new OAuthController();
    Object.assign(controller, {
      repos,
      actionWrapper: authed({ id: "u1", churchId: "ch1", apiName: "MembershipApi", checkAccess: () => !!opts.admin }),
      actionWrapperAnon: anon,
      json: (obj: unknown, status: number = 200) => ({ obj, status })
    });
    return { controller, repos };
  }

  it("lets a public client register itself with https and loopback redirect URIs and issues no secret", async () => {
    const { controller, repos } = mcpController();
    const result = await controller.register(req({ body: { client_name: "Claude", redirect_uris: [claudeCallback, "http://localhost:33418/callback"], token_endpoint_auth_method: "client_secret_post" } }), res) as JsonOut;
    assert.equal(result.status, 201);
    assert.equal(result.obj.client_id, "short");
    assert.equal(result.obj.client_secret, undefined);
    assert.equal(result.obj.token_endpoint_auth_method, "none");
    assert.deepEqual(result.obj.redirect_uris, [claudeCallback, "http://localhost:33418/callback"]);
    assertCalledWithMatching(repos.oAuthClient.save, { clientId: "short", name: "Claude", selfRegistered: true, clientSecret: null });
  });

  for (const [uri] of [["http://evil.example/callback"], ["javascript:alert(1)"], ["https://claude.ai/cb#frag"]]) {
    it(`refuses to register redirect URI ${uri}`, async () => {
      const { controller, repos } = mcpController();
      const result = await controller.register(req({ body: { client_name: "X", redirect_uris: [uri] } }), res) as JsonOut;
      assert.equal(result.status, 400);
      assert.equal(result.obj.error, "invalid_redirect_uri");
      assert.equal(repos.oAuthClient.save.mock.callCount(), 0);
    });
  }

  const authorizeBody = { client_id: "pub1", redirect_uri: claudeCallback, response_type: "code", scope: "people:read", code_challenge: challenge, code_challenge_method: "S256" };
  it("requires an admin session and separate consent, never a caller-supplied admin scope", async () => {
    const { controller, repos } = mcpController();
    const denied = await controller.authorize(req({ body: { ...authorizeBody, delegate_admin: true } }), res) as JsonOut;
    assert.equal(denied.status, 403);
    Object.assign(controller, { actionWrapper: authed({ id: "u1", churchId: "ch1", checkAccess: () => true }) });
    const redelegation = await controller.authorize(req({ body: { ...authorizeBody, delegate_admin: true } }), res) as JsonOut;
    assert.equal(redelegation.status, 403);
    const forged = await controller.authorize(req({ body: { ...authorizeBody, scope: "people:read admin:full" } }), res) as JsonOut;
    assert.equal(forged.obj.error, "invalid_scope");
    assert.equal(repos.oAuthCode.save.mock.callCount(), 0);
    const admin = mcpController({ admin: true });
    await admin.controller.authorize(req({ body: authorizeBody }), res);
    assertCalledWithMatching(admin.repos.oAuthCode.save, { scopes: "people:read" });
  });

  it("binds full delegation to the approved PKCE grant and rechecks the global role on refresh", async () => {
    const opts: { code?: OAuthCode; admin: boolean } = { admin: true };
    const { controller, repos } = mcpController(opts);
    await controller.authorize(req({ body: { ...authorizeBody, delegate_admin: true } }), res);
    opts.code = repos.oAuthCode.save.mock.calls[0].arguments[0];
    assert.equal(opts.code.scopes, "admin:full");
    const body = { grant_type: "authorization_code", code: opts.code.code, client_id: "pub1", redirect_uri: claudeCallback, code_verifier: verifier };
    const result = await controller.token(req({ body }), res) as JsonOut;
    assert.equal(result.obj.scope, "admin:full");
    assertCalledWith(repos.rolePermission.loadUserPermissionInChurch, "u1", "0");
    assertCalledWith(helpersMock.UserHelper.loadExpandedPermissions, "u1", "ch1", repos, globalApis);
    assert.deepEqual(authMock.AuthenticatedUser.getCombinedApiJwt.mock.calls.at(-1).arguments[3], []);
    const saved = repos.oAuthToken.save.mock.calls[0].arguments[0];
    Object.assign(repos.oAuthToken, { loadByRefreshToken: async () => saved });
    repos.rolePermission.loadUserPermissionInChurch.mock.mockImplementationOnce(async () => ({ apis: [] }));
    const refresh = await controller.token(req({ body: { grant_type: "refresh_token", client_id: "pub1", refresh_token: result.obj.refresh_token } }), res) as JsonOut;
    assert.equal(refresh.obj.error, "invalid_grant");
    assert.equal(repos.oAuthToken.save.mock.callCount(), 1);
  });

  it("never upgrades a legacy scope string to a delegated grant", async () => {
    const code: OAuthCode = { id: "code1", code: "legacy", clientId: "pub1", userChurchId: "uc1", redirectUri: claudeCallback, scopes: "admin:full", codeChallenge: challenge };
    const { controller, repos } = mcpController({ code });
    await controller.token(req({ body: { grant_type: "authorization_code", code: code.code, client_id: "pub1", redirect_uri: claudeCallback, code_verifier: verifier } }), res);
    assert.equal(repos.rolePermission.loadUserPermissionInChurch.mock.callCount(), 0);
    assert.deepEqual(authMock.AuthenticatedUser.getCombinedApiJwt.mock.calls.at(-1).arguments[3], ["admin:full"]);
  });

  it("stores the S256 code challenge with the authorization code", async () => {
    const { controller, repos } = mcpController();
    const result = await controller.authorize(req({ body: { client_id: "pub1", redirect_uri: claudeCallback, response_type: "code", scope: "people:read", code_challenge: challenge, code_challenge_method: "S256" } }), res) as JsonOut;
    assert.ok(result.obj.code);
    assertCalledWithMatching(repos.oAuthCode.save, { codeChallenge: challenge, codeChallengeMethod: "S256", userChurchId: "uc1" });
  });

  it("requires a code challenge from a client that has no secret", async () => {
    const { controller, repos } = mcpController();
    const result = await controller.authorize(req({ body: { client_id: "pub1", redirect_uri: claudeCallback, response_type: "code", scope: "people:read" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_request");
    assert.equal(repos.oAuthCode.save.mock.callCount(), 0);
  });

  it("rejects a redirect URI that is only a prefix of a registered one", async () => {
    const { controller, repos } = mcpController();
    const result = await controller.authorize(req({ body: { client_id: "pub1", redirect_uri: "https://claude.ai/api", response_type: "code", scope: "", code_challenge: challenge, code_challenge_method: "S256" } }), res) as JsonOut;
    assert.equal(result.obj.error, "invalid_redirect_uri");
    assert.equal(repos.oAuthCode.save.mock.callCount(), 0);
  });

  it("exchanges a code for tokens with the matching code_verifier and no secret, form-encoded", async () => {
    const { AuthenticatedUser } = authMock;
    AuthenticatedUser.getCombinedApiJwt.mock.mockImplementation(() => "jwt");
    const code: OAuthCode = { id: "code1", code: "c0de", clientId: "pub1", userChurchId: "uc1", redirectUri: claudeCallback, scopes: "people:read", codeChallenge: challenge, codeChallengeMethod: "S256", expiresAt: new Date(Date.now() + 60000) };
    const { controller, repos } = mcpController({ code });
    const body = new URLSearchParams({ grant_type: "authorization_code", code: "c0de", client_id: "pub1", redirect_uri: claudeCallback, code_verifier: verifier, resource: "https://api.example/mcp" }).toString();
    const result = await controller.token(req({ body }), res) as JsonOut;
    assert.equal(result.obj.access_token, "jwt");
    assert.ok(result.obj.refresh_token);
    assertCalledWith(repos.oAuthCode.consume, "code1");
  });

  it("refuses the exchange when the code_verifier does not match", async () => {
    const code: OAuthCode = { id: "code1", code: "c0de", clientId: "pub1", userChurchId: "uc1", redirectUri: claudeCallback, scopes: "people:read", codeChallenge: challenge, codeChallengeMethod: "S256", expiresAt: new Date(Date.now() + 60000) };
    const { controller, repos } = mcpController({ code });
    const result = await controller.token(req({ body: { grant_type: "authorization_code", code: "c0de", client_id: "pub1", code_verifier: "x".repeat(43) } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_grant");
    assert.equal(repos.oAuthCode.consume.mock.callCount(), 0);
  });
});

describe("OAuthController refresh rotation grace window (#1024)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let seq = 0;

  function refreshController(rows: OAuthToken[]) {
    const helpers = helpersMock;
    helpers.UniqueIdHelper.secret = () => "rt" + (++seq);
    const { AuthenticatedUser } = authMock;
    AuthenticatedUser.getCombinedApiJwt.mock.mockImplementation(() => "jwt");
    const repos = {
      oAuthClient: { loadByClientIdAndSecret: mock.fn(async () => ({ clientId: "fp", name: "FreePlay", clientSecret: "s" })), loadByClientId: mock.fn(async () => null) },
      userChurch: { load: mock.fn(async () => ({ id: "uc1", userId: "u1", churchId: "ch1", personId: "p1" })) },
      user: { load: mock.fn(async () => ({ id: "u1", email: "a@b.c" })) },
      church: { loadById: mock.fn(async () => ({ id: "ch1", name: "Grace", subDomain: "grace" })) },
      person: { loadByIdsOnly: mock.fn(async () => [{ membershipStatus: "Member" }]) },
      groupMember: { loadForPeople: mock.fn(async () => []) },
      oAuthToken: {
        loadByRefreshToken: mock.fn(async (rt: string) => rows.find((r) => r.refreshToken === rt) ?? null),
        load: mock.fn(async (id: string) => rows.find((r) => r.id === id) ?? null),
        save: mock.fn(async (t: OAuthToken) => {
          if (!t.id) { t.id = "tok" + (++seq); rows.push({ ...t }); return t; }
          const i = rows.findIndex((r) => r.id === t.id);
          rows[i] = { ...t };
          return t;
        }),
        delete: mock.fn(async (id: string) => { const i = rows.findIndex((r) => r.id === id); if (i >= 0) rows.splice(i, 1); })
      }
    };
    const controller = new OAuthController();
    Object.assign(controller, {
      repos,
      actionWrapperAnon: anon,
      json: (obj: unknown, status: number = 200) => ({ obj, status })
    });
    const refresh = (rt: string) => controller.token(req({ body: { grant_type: "refresh_token", refresh_token: rt, client_id: "fp", client_secret: "s" } }), res) as Promise<JsonOut>;
    return { refresh, repos };
  }

  const tvToken = (): OAuthToken => ({ id: "tv0", clientId: "fp", userChurchId: "uc1", refreshToken: "old", scopes: "plans", planTypeId: "pt1", expiresAt: new Date(Date.now() + 80 * DAY) });

  afterEach(() => mock.timers.reset());

  it("keeps the old refresh token for a short grace window instead of deleting it", async () => {
    const rows = [tvToken()];
    const { refresh } = refreshController(rows);
    const result = await refresh("old");
    assert.equal(result.status, 200);
    assert.notEqual(result.obj.refresh_token, "old");
    const old = rows.find((r) => r.id === "tv0");
    assert.ok(old);
    assert.equal(old.replacedById, rows.find((r) => r.refreshToken === result.obj.refresh_token).id);
    assert.ok(new Date(old.expiresAt).getTime() <= Date.now() + 7 * DAY + 1000);
  });

  it("lets a TV that missed the rotation reply refresh again with its old token and keeps the plan type", async () => {
    const rows = [tvToken()];
    const { refresh } = refreshController(rows);
    const lost = await refresh("old");
    const retry = await refresh("old");
    assert.equal(retry.status, 200);
    assert.equal(retry.obj.plan_type_id, "pt1");
    assert.notEqual(retry.obj.refresh_token, lost.obj.refresh_token);
    // The reply that never arrived does not linger as a second live connection.
    assert.equal(rows.find((r) => r.refreshToken === lost.obj.refresh_token), undefined);
    assert.equal(rows.filter((r) => !r.replacedById).length, 1);
    const next = await refresh(retry.obj.refresh_token);
    assert.equal(next.status, 200);
  });

  it("refuses the old token once the token that replaced it has been used", async () => {
    const rows = [tvToken()];
    const { refresh } = refreshController(rows);
    const first = await refresh("old");
    await refresh(first.obj.refresh_token);
    const replay = await refresh("old");
    assert.equal(replay.status, 400);
    assert.equal(replay.obj.error, "invalid_grant");
  });

  it("refuses the old token after the grace window", async () => {
    const rows = [tvToken()];
    const { refresh } = refreshController(rows);
    await refresh("old");
    mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval", "setImmediate"], now: Date.now() + 8 * DAY });
    const late = await refresh("old");
    assert.equal(late.status, 400);
    assert.equal(late.obj.error, "invalid_grant");
  });

  it("revokes the rotated tokens along with the connection", async () => {
    const repos = {
      oAuthToken: { load: mock.fn(async () => ({ id: "tok2", userChurchId: "uc1" })), delete: mock.fn(), deleteWithPredecessors: mock.fn((_id: string) => undefined) },
      userChurch: { loadByUserId: mock.fn(async () => ({ id: "uc1" })) }
    };
    const controller = new OAuthController();
    Object.assign(controller, {
      repos,
      actionWrapper: authed({ id: "u1", churchId: "ch1", checkAccess: () => true }),
      json: (obj: unknown, status: number = 200) => ({ obj, status })
    });
    const result = await controller.deleteConnection("tok2", req({}), res) as JsonOut;
    assert.equal(result.status, 200);
    assertCalledWith(repos.oAuthToken.deleteWithPredecessors, "tok2");
  });

  it("still refuses a refresh token past its own expiry", async () => {
    const rows = [{ ...tvToken(), expiresAt: new Date(Date.now() - DAY) }];
    const { refresh } = refreshController(rows);
    const result = await refresh("old");
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_grant");
  });
});

describe("OAuthController device authorization client check", () => {
  function deviceAuthController(client: ClientRow) {
    const repos = {
      oAuthClient: { loadByClientId: mock.fn(async () => client) },
      oAuthDeviceCode: { save: mock.fn(async (d: OAuthDeviceCode) => d) }
    };
    const controller = new OAuthController();
    Object.assign(controller, {
      repos,
      actionWrapperAnon: anon,
      json: (obj: unknown, status: number = 200) => ({ obj, status })
    });
    return { controller, repos };
  }

  it("refuses device codes for self-registered clients, which only sign in with a code and PKCE", async () => {
    const { controller, repos } = deviceAuthController({ id: "cl1", clientId: "pub1", name: "Church TV", clientSecret: null, redirectUris: "https://claude.ai/api/mcp/auth_callback", selfRegistered: 1 });
    const result = await controller.deviceAuthorize(req({ body: { client_id: "pub1" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_client");
    assert.equal(repos.oAuthDeviceCode.save.mock.callCount(), 0);
  });

  it("still issues device codes for clients we registered", async () => {
    const { controller, repos } = deviceAuthController({ id: "cl2", clientId: "freeplay", name: "FreePlay", clientSecret: "s", redirectUris: "", selfRegistered: 0 });
    const result = await controller.deviceAuthorize(req({ body: { client_id: "freeplay" } }), res) as JsonOut;
    assert.equal(result.obj.device_code, "dc");
    assert.ok(repos.oAuthDeviceCode.save.mock.callCount() > 0);
  });
});

describe("OAuthController credential types", () => {
  const badValues: unknown[] = [1, true, [0], ["abc"], { refreshToken: 1 }];
  function controllerWithoutRepos() {
    // Any repository access throws, so a passing test proves the request never reached a lookup.
    const repos = new Proxy({}, { get: (_t, name) => { throw new Error("unexpected lookup: " + String(name)); } });
    const controller = new OAuthController();
    Object.assign(controller, { repos, actionWrapperAnon: anon, actionWrapper: authed({ id: "u1", churchId: "c1" }), json: (obj: unknown, status: number) => ({ obj, status }) });
    return controller;
  }

  for (const field of [
    "grant_type", "code", "refresh_token", "device_code", "client_id", "client_secret", "redirect_uri", "code_verifier"
  ]) {
    it(`rejects a ${field} that is not text before any lookup`, async () => {
      for (const value of badValues) {
        const result = await controllerWithoutRepos().token(req({ body: { grant_type: "refresh_token", client_id: "c1", refresh_token: "r", [field]: value } }), res) as JsonOut;
        assert.deepEqual(result, { obj: { error: "invalid_request" }, status: 400 });
      }
    });
  }

  it("rejects client ids and user codes that are not text on the other endpoints", async () => {
    const controller = controllerWithoutRepos();
    for (const value of badValues) {
      const results = [
        await controller.authorize(req({ body: { client_id: value } }), res),
        await controller.deviceAuthorize(req({ body: { client_id: value } }), res),
        await controller.approveDevice(req({ body: { user_code: "ABC234", church_id: value } }), res),
        await controller.denyDevice(req({ body: { user_code: value } }), res)
      ] as JsonOut[];
      results.forEach((r) => assert.deepEqual(r, { obj: { error: "invalid_request" }, status: 400 }));
    }
  });
});
