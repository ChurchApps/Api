import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import crypto from "crypto";
import type express from "express";
import { assertCalledWith, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { OAuthRelaySession } from "../../models/index.js";

const setProviderSecret = mock.fn();
const getProvider = mock.fn((): unknown => ({ exchangeCodeForTokens: (...args: unknown[]) => mockExchange(...args) }));
const getProviderConfig = mock.fn(() => ({ oauthBase: "https://login.microsoftonline.com/common/oauth2/v2.0", clientId: "49a15ab2-868f-4612-8b03-c1c7fae485f1" }));

const mockExchange = mock.fn();
const mockRefresh = mock.fn();
const mockAllow = mock.fn(async () => true);
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class {} } });
mock.module("../../helpers/PublicPersonRateLimiter.js", { exports: { PublicPersonRateLimiter: { allow: (...args: unknown[]) => mockAllow(...(args as [])) } } });
mock.module("../../helpers/LoginRateLimiter.js", { exports: { LoginRateLimiter: { getClientIp: () => "203.0.113.9" } } });
mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret,
    getProvider,
    getProviderConfig,
    TokenHelper: class { refreshToken(...args: unknown[]) { return mockRefresh(...args); } }
  }
});

const { ProviderRelayTokenController } = await import("../ProviderRelayTokenController.js");

type JsonOut = { obj: Record<string, unknown>; status: number };
const req = (data: Partial<express.Request>) => data as express.Request;
const res = {} as express.Response;

const VERIFIER = "a".repeat(64);
const CHALLENGE = crypto.createHash("sha256").update(VERIFIER).digest("base64url");
const REDIRECT = "https://api.example/membership/oauth/relay/callback";

function harness(session: OAuthRelaySession | null) {
  const repos = { oAuthRelaySession: { loadBySessionCode: mock.fn(async () => session), delete: mock.fn() } };
  const controller = new ProviderRelayTokenController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status?: number) => ({ obj, status: status ?? 200 })
  });
  return { controller, repos };
}

describe("ProviderRelayTokenController", () => {
  beforeEach(() => {
    // jest.clearAllMocks(): forget the calls of every shared mock (implementations stay).
    for (const fn of [mockExchange, mockRefresh, mockAllow, setProviderSecret, getProvider, getProviderConfig]) fn.mock.resetCalls();
    process.env.ONEDRIVE_CLIENT_SECRET = "od-secret";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "gd-secret";
    mockExchange.mock.mockImplementation(async () => ({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "Files.Read.All", token_type: "Bearer", created_at: 100 }));
    mockRefresh.mock.mockImplementation(async () => ({ access_token: "new-at", refresh_token: "new-rt", expires_in: 3600, scope: "Files.Read.All", token_type: "Bearer", created_at: 200 }));
  });

  for (const provider of ["onedrive", "googledrive"]) {
    it(`exchanges the captured ${provider} code when the verifier matches`, async () => {
      const session: OAuthRelaySession = { id: "s1", provider, status: "completed", authCode: "captured-code", redirectUri: `${REDIRECT}\n${CHALLENGE}` };
      const { controller, repos } = harness(session);
      const result = await controller.exchange("ABCD2345", req({ body: { codeVerifier: VERIFIER } }), res) as JsonOut;
      assertCalledWith(mockExchange, "captured-code", VERIFIER, REDIRECT);
      assertCalledWith(repos.oAuthRelaySession.delete, "s1");
      assert.equal(result.status, 200);
      assertObjectContains(result.obj, { status: "completed", access_token: "at", refresh_token: "rt" });
      assertCalledWith(setProviderSecret, "onedrive", "od-secret");
    });
  }

  it("returns pending and leaves the session in place", async () => {
    const session: OAuthRelaySession = { id: "s1", provider: "onedrive", status: "pending", authCode: null, redirectUri: `${REDIRECT}\n${CHALLENGE}`, expiresAt: new Date(Date.now() + 50_000) };
    const { controller, repos } = harness(session);
    const result = await controller.exchange("ABCD2345", req({ body: { codeVerifier: VERIFIER } }), res) as JsonOut;
    assert.equal(result.obj.status, "pending");
    assert.ok(result.obj.expiresIn > 0);
    assert.ok(!("authCode" in result.obj));
    assert.equal(mockExchange.mock.callCount(), 0);
    assert.equal(repos.oAuthRelaySession.delete.mock.callCount(), 0);
  });

  it("rejects a verifier that does not match the stored challenge", async () => {
    const session: OAuthRelaySession = { id: "s1", provider: "onedrive", status: "completed", authCode: "captured-code", redirectUri: `${REDIRECT}\n${CHALLENGE}` };
    const { controller, repos } = harness(session);
    const result = await controller.exchange("ABCD2345", req({ body: { codeVerifier: "b".repeat(64) } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "invalid_grant");
    assert.equal(getProvider.mock.callCount(), 0);
    assert.equal(repos.oAuthRelaySession.delete.mock.callCount(), 0);
  });

  it("rejects providers that do not need a server secret", async () => {
    const session: OAuthRelaySession = { id: "s1", provider: "dropbox", status: "completed", authCode: "c", redirectUri: `${REDIRECT}\n${CHALLENGE}` };
    const dropbox = await harness(session).controller.exchange("ABCD2345", req({ body: { codeVerifier: VERIFIER } }), res) as JsonOut;
    const go = await harness({ ...session, provider: "gocurriculum" }).controller.exchange("ABCD2345", req({ body: { codeVerifier: VERIFIER } }), res) as JsonOut;
    assert.equal(dropbox.obj.error, "unsupported_provider");
    assert.equal(go.obj.error, "unsupported_provider");
    assert.equal(getProvider.mock.callCount(), 0);
  });

  it("refreshes onedrive and googledrive and rejects anything else", async () => {
    const { controller } = harness(null);
    const ok = await controller.refresh(req({ body: { provider: "onedrive", refreshToken: "refresh-1" } }), res) as JsonOut;
    assert.equal(ok.status, 200);
    assertObjectContains(ok.obj, { access_token: "new-at", refresh_token: "new-rt" });
    // expect.anything(): any value but null/undefined.
    assert.ok(callArgs(mockRefresh).some((a) => a.length === 2 && a[0] != null && objectContains(a[1], { refresh_token: "refresh-1" })));
    const denied = await controller.refresh(req({ body: { provider: "gocurriculum", refreshToken: "refresh-1" } }), res) as JsonOut;
    assert.equal(denied.status, 400);
    assert.equal(denied.obj.error, "unsupported_provider");
  });

  it("stops asking Go about catalog tokens once a caller goes over the limit", async () => {
    const getCatalog = mock.fn(async () => ({ catalog: [] as unknown[] }));
    getProvider.mock.mockImplementation(() => ({ getCatalog }));
    mockAllow.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = harness({});
    const result = await controller.goCurriculumCatalog(req({ body: { groupId: "elementary", accessToken: "guess" } }), res) as JsonOut;
    assert.equal(result.status, 429);
    assert.equal(getCatalog.mock.callCount(), 0);
    assertCalledWith(mockAllow, repos, "203.0.113.9", "", "go-catalog", 300, 3600);
  });

  it("serves the Go catalog only for a token Go verifies", async () => {
    const getCatalog = mock.fn(async (groupId: string, auth: { access_token?: string }) => (auth.access_token === "good" ? { catalog: [{ id: groupId }] } : null));
    getProvider.mock.mockImplementation(() => ({ getCatalog }));
    process.env.GOCURRICULUM_FEEDS = "{\"elementary\":\"https://feeds.test/e\"}";
    const { controller } = harness(null);
    const ok = await controller.goCurriculumCatalog(req({ body: { groupId: "elementary", accessToken: "good" } }), res) as JsonOut;
    assert.deepEqual(ok, { obj: { catalog: [{ id: "elementary" }] }, status: 200 });
    assertCalledWith(setProviderSecret, "gocurriculumFeeds", process.env.GOCURRICULUM_FEEDS);
    const bad = await controller.goCurriculumCatalog(req({ body: { groupId: "elementary", accessToken: "bad" } }), res) as JsonOut;
    assert.equal(bad.status, 404);
    const missing = await controller.goCurriculumCatalog(req({ body: { groupId: "elementary" } }), res) as JsonOut;
    assert.equal(missing.status, 400);
  });
});
