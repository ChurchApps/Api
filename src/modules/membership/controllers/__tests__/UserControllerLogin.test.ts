import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import jsonwebtoken from "jsonwebtoken";
import type { LoginUserChurch, User, UserMfa } from "../../models/index.js";

// Stands in for any express-validator chain: every property and call returns the chain again.
type Chain = { (...args: unknown[]): Chain; [key: string]: Chain };
const chain: Chain = new Proxy(function () {} as Chain, { get: () => chain, apply: () => chain });

// jest's mockReset() in beforeEach: these are recreated there, and the module mocks call through to the current one.
let compareSync = mock.fn((..._args: unknown[]): unknown => undefined);
let loadUserByJwt = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const authLogin = mock.fn(async (churches: LoginUserChurch[], user: User) => ({ user: { id: user.id, email: user.email }, userChurches: churches }));

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("express-validator", { exports: { body: () => chain, oneOf: () => chain, validationResult: mock.fn(() => ({ isEmpty: () => true, array: () => [] })) } });
{
  const compare = (...args: unknown[]) => compareSync(...args);
  mock.module("bcryptjs", { exports: { default: { compareSync: compare, hashSync: mock.fn(() => "hashed") }, compareSync: compare } });
}
mock.module("../../auth/index.js", {
  exports: {
    AuthenticatedUser: {
      login: authLogin,
      loadUserByJwt: (...args: unknown[]) => loadUserByJwt(...args)
    }
  }
});
{
  const { LoginRateLimiter } = await import("../../helpers/LoginRateLimiter.js");
  mock.module("../../helpers/index.js", {
    exports: {
      LoginRateLimiter,
      UserHelper: { replaceDomainAdminPermissions: mock.fn(), addAllReportingPermissions: mock.fn() },
      UserChurchHelper: { createForNewUser: mock.fn() },
      UniqueIdHelper: { shortId: () => "tmp" },
      Environment: { currentEnvironment: "test", jwtSecret: "test-secret" },
      Permissions: { server: { admin: "serverAdmin" }, people: { edit: "peopleEdit" } },
      AuditLogHelper: { getClientIp: mock.fn(() => "1.1.1.1"), logLogin: mock.fn(), log: mock.fn() },
      MauticHelper: { trackLogin: mock.fn(() => Promise.resolve()) },
      ChurchHelper: { appendLogos: mock.fn(async () => {}) },
      // Stubs only: imported by UserController, unused here (jest gave undefined).
      AuthGuidHelper: {},
      PublicPersonRateLimiter: {}
    }
  });
}
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
// EncryptionHelper is a stub only (MfaHelper imports it; jest gave undefined).
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: (arr: Record<string, unknown>[], k: string, v: unknown) => (arr || []).find((x) => x[k] === v) || null, getAll: () => [] }, EncryptionHelper: {} } });

const { UserController } = await import("../UserController.js");
const { LoginRateLimiter } = await import("../../helpers/LoginRateLimiter.js");
const { MfaHelper } = await import("../../helpers/MfaHelper.js");
const { TotpHelper } = await import("../../helpers/TotpHelper.js");

type Result = { status?: number; obj?: Record<string, unknown> & { user?: User; mfaToken?: string } };
const res = {} as express.Response;
const anon = (_req: express.Request, _res: express.Response, action: () => unknown) => action();
interface AttemptStore {
  counts: Record<string, number>;
  repo: { exceedsLimit: Mock<(buckets: { key: string; max: number }[]) => Promise<boolean>>; increment: Mock<(key: string) => Promise<void>>; clear: Mock<(keys: string[]) => Promise<void>> };
}

interface ControllerOpts {
  user?: User | null;
  attempts?: AttemptStore;
  authUser?: User;
  userMfa?: { isEnabled: Mock<() => Promise<boolean>> };
  userChurches?: LoginUserChurch[];
  loginChurches?: LoginUserChurch[];
}

// Stands in for the loginAttempts table, shared by every controller built in one test.
function attemptStore(): AttemptStore {
  const counts: Record<string, number> = {};
  return {
    counts,
    repo: {
      exceedsLimit: mock.fn(async (buckets: { key: string; max: number }[]) => buckets.some(({ key, max }) => (counts[key] ?? 0) >= max)),
      increment: mock.fn(async (key: string) => { counts[key] = (counts[key] ?? 0) + 1; }),
      clear: mock.fn(async (keys: string[]) => { keys.forEach((k) => delete counts[k]); })
    }
  };
}

function userController(opts: ControllerOpts = {}) {
  const existing = opts.user ?? null;
  const attempts = opts.attempts ?? attemptStore();
  const repos = {
    user: {
      loadByEmail: mock.fn(async () => existing),
      loadByAuthGuid: mock.fn(async () => opts.authUser ?? null),
      load: mock.fn(async () => existing),
      recordLogin: mock.fn(async (_userId: string, _timestamp: Date) => {})
    },
    userMfa: opts.userMfa ?? { isEnabled: mock.fn(async () => false) },
    rolePermission: { loadForUser: mock.fn(async () => opts.userChurches ?? [{ church: { id: "c1", name: "Test Church" } }]) },
    loginAttempt: attempts.repo
  };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: anon,
    json: (obj: unknown, status: number) => ({ obj, status }),
    denyAccess: (errors: string[]) => ({ obj: { errors }, status: 401 }),
    error: (errors: string[]) => ({ obj: { errors }, status: 500 }),
    getUserChurches: mock.fn(async () => opts.loginChurches ?? [{ church: { id: "c1", name: "Test Church" }, person: { id: "p1" } }])
  });
  return { controller, repos, attempts };
}

function credReq(body: Record<string, unknown> = {}) {
  return { body: { email: "a@b.c", password: "secret1", ...body }, headers: {}, socket: { remoteAddress: "1.1.1.1" } } as express.Request;
}

beforeEach(() => {
  compareSync = mock.fn((..._args: unknown[]): unknown => undefined);
  authLogin.mock.resetCalls();
  loadUserByJwt = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
});

describe("UserController.verifyCredentials oracle", () => {
  it("returns the same 401 for unknown email and bad password", async () => {
    const unknown = userController({ user: null });
    const unknownResult = await unknown.controller.verifyCredentials(credReq({ email: "missing@b.c" }), res) as Result;
    const known = userController({ user: { id: "u1", email: "a@b.c", password: "hash" } });
    compareSync.mock.mockImplementation(() => false);
    const badPwResult = await known.controller.verifyCredentials(credReq(), res) as Result;
    assert.deepEqual(unknownResult, { obj: { errors: ["Login failed"] }, status: 401 });
    assert.deepEqual(badPwResult, unknownResult);
    assert.equal(known.repos.rolePermission.loadForUser.mock.callCount(), 0);
  });

  it("spends one bcrypt compare on an unknown email, so the two failures cost the same", async () => {
    const { controller } = userController({ user: null });
    await controller.verifyCredentials(credReq({ email: "missing@b.c" }), res);
    assert.equal(compareSync.mock.callCount(), 1);
    assert.match(compareSync.mock.calls[0].arguments[1] as string, /^\$2[aby]\$10\$/);
  });

  it("returns churches when credentials match", async () => {
    const { controller } = userController({ user: { id: "u1", email: "a@b.c", password: "hash" } });
    compareSync.mock.mockImplementation(() => true);
    const result = await controller.verifyCredentials(credReq(), res) as Result;
    assert.deepEqual(result, { obj: { churches: ["Test Church"] }, status: 200 });
  });
});

describe("UserController.login", () => {
  // Production: "reading 'trim'" 500 on /membership/users/login for a body with no email, jwt, authGuid or mfaToken.
  for (const [email] of [[undefined], [12345]]) {
    it(`fails the login without crashing when email is ${email}`, async () => {
      compareSync.mock.mockImplementation(() => false);
      const { controller, repos } = userController({ user: null });
      const result = await controller.login(credReq({ email }), res) as Result;
      assert.equal(result.status, 401);
      assert.equal(repos.user.loadByEmail.mock.callCount(), 0);
      assert.equal(compareSync.mock.callCount(), 1);
    });
  }

  it("returns the same 401 for unknown email and bad password", async () => {
    const unknown = userController({ user: null });
    const unknownResult = await unknown.controller.login(credReq({ email: "missing@b.c" }), res) as Result;
    const known = userController({ user: { id: "u1", email: "a@b.c", password: "hash" } });
    compareSync.mock.mockImplementation(() => false);
    const badPwResult = await known.controller.login(credReq(), res) as Result;
    assert.deepEqual(unknownResult, { obj: { errors: ["Login failed"] }, status: 401 });
    assert.deepEqual(badPwResult, unknownResult);
    assert.equal(authLogin.mock.callCount(), 0);
  });

  it("spends one bcrypt compare on an unknown email, so the two failures cost the same", async () => {
    const { controller } = userController({ user: null });
    await controller.login(credReq({ email: "missing@b.c" }), res);
    assert.equal(compareSync.mock.callCount(), 1);
    assert.match(compareSync.mock.calls[0].arguments[1] as string, /^\$2[aby]\$10\$/);
  });

  it("returns 200 when credentials match", async () => {
    const { controller, repos } = userController({ user: { id: "u1", email: "a@b.c", password: "hash" } });
    compareSync.mock.mockImplementation(() => true);
    const result = await controller.login(credReq(), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(result.obj.user.email, "a@b.c");
    assert.equal(repos.user.recordLogin.mock.callCount(), 1);
    assert.equal(repos.user.recordLogin.mock.calls[0].arguments[0], "u1");
    assert.ok(repos.user.recordLogin.mock.calls[0].arguments[1] instanceof Date);
    assert.ok(authLogin.mock.callCount() > 0);
  });
});

describe("UserController credential rate limit", () => {
  it("counts failures in shared storage rather than process memory", async () => {
    const attempts = attemptStore();
    const { controller } = userController({ user: null, attempts });
    await controller.login(credReq(), res);
    // A different controller instance stands in for a second Lambda container.
    const other = userController({ user: null, attempts });
    await other.controller.login(credReq(), res);
    assert.equal(attempts.counts["account|a@b.c"], 2);
    assert.equal(attempts.counts["ip|1.1.1.1"], 2);
  });

  it("returns 429 on login once the account bucket is full and skips the user lookup", async () => {
    const attempts = attemptStore();
    attempts.counts["account|a@b.c"] = LoginRateLimiter.maxPerAccount;
    const { controller, repos } = userController({ user: null, attempts });
    const result = await controller.login(credReq(), res) as Result;
    assert.deepEqual(result, { obj: { errors: ["Too many requests"] }, status: 429 });
    assert.equal(repos.user.loadByEmail.mock.callCount(), 0);
  });

  it("returns 429 on verifyCredentials once the account bucket is full and skips the user lookup", async () => {
    const attempts = attemptStore();
    attempts.counts["account|a@b.c"] = LoginRateLimiter.maxPerAccount;
    const { controller, repos } = userController({ user: null, attempts });
    const result = await controller.verifyCredentials(credReq(), res) as Result;
    assert.deepEqual(result, { obj: { errors: ["Too many requests"] }, status: 429 });
    assert.equal(repos.user.loadByEmail.mock.callCount(), 0);
  });

  it("blocks a spray across many accounts from one ip", async () => {
    const attempts = attemptStore();
    attempts.counts["ip|1.1.1.1"] = LoginRateLimiter.maxPerIp;
    const { controller, repos } = userController({ user: null, attempts });
    const result = await controller.login(credReq({ email: "fresh@b.c" }), res) as Result;
    assert.deepEqual(result, { obj: { errors: ["Too many requests"] }, status: 429 });
    assert.equal(repos.user.loadByEmail.mock.callCount(), 0);
  });

  it("clears the account counter after a successful login, but not the ip counter", async () => {
    const attempts = attemptStore();
    const { controller } = userController({ user: null, attempts });
    await controller.login(credReq(), res);
    assert.equal(attempts.counts["account|a@b.c"], 1);

    const ok = userController({ user: { id: "u1", email: "a@b.c", password: "hash" }, attempts });
    compareSync.mock.mockImplementation(() => true);
    const result = await ok.controller.login(credReq(), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(attempts.counts["account|a@b.c"], undefined);
    assert.equal(attempts.counts["ip|1.1.1.1"], 1);
  });

  it("does not throttle a jwt refresh, even from an ip that is over the limit", async () => {
    const attempts = attemptStore();
    attempts.counts["ip|1.1.1.1"] = LoginRateLimiter.maxPerIp;
    const { controller } = userController({ user: null, attempts });
    loadUserByJwt.mock.mockImplementation(async () => ({ id: "u1", email: "a@b.c" }));
    const result = await controller.login({ body: { jwt: "refresh-token" }, headers: {}, socket: { remoteAddress: "1.1.1.1" } } as express.Request, res) as Result;
    assert.equal(result.status, 200);
    assert.ok(loadUserByJwt.mock.callCount() > 0);
  });

  it("does not let a spoofed x-forwarded-for reset the ip bucket", async () => {
    const attempts = attemptStore();
    attempts.counts["ip|203.0.113.7"] = LoginRateLimiter.maxPerIp;
    const { controller } = userController({ user: null, attempts });
    // Attacker prepends their own hop; API Gateway appends the real source ip last.
    const req = credReq({ email: "fresh@b.c" });
    req.headers = { "x-forwarded-for": "8.8.8.8, 203.0.113.7" };
    const result = await controller.login(req, res) as Result;
    assert.equal(result.status, 429);
  });
});

describe("UserController.login two-factor", () => {
  const secret = TotpHelper.generateSecret();
  function mfaRepo() {
    const row: UserMfa = { userId: "u1", secret, enabled: true, lastUsedStep: null, backupCodes: JSON.stringify([MfaHelper.hashBackupCode("abcde-fghjk")]) };
    return {
      row,
      isEnabled: mock.fn(async () => true),
      load: mock.fn(async () => ({ ...row })),
      claimStep: mock.fn(async (_id: string, step: number) => {
        if (row.lastUsedStep !== null && row.lastUsedStep >= step) return false;
        row.lastUsedStep = step;
        return true;
      }),
      replaceBackupCodes: mock.fn(async (_id: string, expected: string, next: string) => {
        if (row.backupCodes !== expected) return false;
        row.backupCodes = next;
        return true;
      })
    };
  }

  beforeEach(() => { mock.method(MfaHelper, "decryptSecret", (s: string) => s); });

  it("answers a correct password with a challenge instead of tokens", async () => {
    const { controller } = userController({ user: { id: "u1", email: "a@b.c", password: "hash" }, userMfa: mfaRepo() });
    compareSync.mock.mockImplementation(() => true);
    const result = await controller.login(credReq(), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(result.obj.mfaRequired, true);
    assert.equal(result.obj.user, undefined);
    assert.equal(MfaHelper.verifyLoginToken(result.obj.mfaToken), "u1");
    assert.equal(authLogin.mock.callCount(), 0);
  });

  it("logs in with the challenge token and a current code, and refuses the same code twice", async () => {
    const userMfa = mfaRepo();
    const { controller } = userController({ user: { id: "u1", email: "a@b.c" }, userMfa });
    const mfaToken = MfaHelper.createLoginToken("u1");
    const code = TotpHelper.codeAt(secret, TotpHelper.currentStep());
    const ok = await controller.login({ body: { mfaToken, mfaCode: code }, headers: {}, socket: { remoteAddress: "1.1.1.1" } } as express.Request, res) as Result;
    assert.equal(ok.status, 200);
    assert.equal(ok.obj.user.id, "u1");
    const replay = await controller.login({ body: { mfaToken, mfaCode: code }, headers: {}, socket: { remoteAddress: "1.1.1.1" } } as express.Request, res) as Result;
    assert.deepEqual(replay, { obj: { errors: ["Invalid code"] }, status: 401 });
  });

  it("accepts a backup code once", async () => {
    const userMfa = mfaRepo();
    const { controller } = userController({ user: { id: "u1", email: "a@b.c" }, userMfa });
    const body = { mfaToken: MfaHelper.createLoginToken("u1"), mfaCode: "ABCDE FGHJK" };
    assert.equal(((await controller.login({ body, headers: {}, socket: {} } as express.Request, res)) as Result).status, 200);
    assert.equal(((await controller.login({ body, headers: {}, socket: {} } as express.Request, res)) as Result).status, 401);
  });

  it("rejects a forged challenge token and a user jwt posing as one", async () => {
    const { controller } = userController({ user: { id: "u1", email: "a@b.c" }, userMfa: mfaRepo() });
    const code = TotpHelper.codeAt(secret, TotpHelper.currentStep());
    const userJwt = jsonwebtoken.sign({ id: "u1", purpose: "mfa" }, "test-secret");
    const result = await controller.login({ body: { mfaToken: userJwt, mfaCode: code }, headers: {}, socket: {} } as express.Request, res) as Result;
    assert.equal(result.status, 401);
  });

  it("does not challenge a jwt refresh", async () => {
    const { controller } = userController({ user: null, userMfa: mfaRepo() });
    loadUserByJwt.mock.mockImplementation(async () => ({ id: "u1", email: "a@b.c" }));
    const result = await controller.login({ body: { jwt: "refresh" }, headers: {}, socket: {} } as express.Request, res) as Result;
    assert.equal(result.obj.user.id, "u1");
  });
});
