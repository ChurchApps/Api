import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import bcrypt from "bcryptjs";
import type express from "express";
import type { AuthenticatedUser as ApiUser } from "@churchapps/apihelper";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";
import type { User } from "../../models/index.js";

mock.module("../MembershipBaseController.js", {
  exports: {
    MembershipBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      denyAccess(errors: string[]) { return { errors, status: 401 }; }
      error(errors: string[]) { return { errors, status: 500 }; }
    }
  }
});
const publicPersonAllow = mock.fn((..._args: unknown[]): boolean | Promise<boolean> => true);
const UserHelper = { sendWelcomeEmail: mock.fn(), sendForgotEmail: mock.fn(), sendEmailChangeCode: mock.fn(async (..._args: unknown[]) => {}), sendInviteEmail: mock.fn((..._args: unknown[]): unknown => undefined) };
const UserChurchHelper = { createForNewUser: mock.fn() };
const Environment = { currentEnvironment: "test", isMailConfigured: true, emailOnRegistration: false };
const AuditLogHelper = { getClientIp: () => "1.1.1.1", logLogin: mock.fn(), log: mock.fn() };
{
  const { AuthGuidHelper } = await import("../../helpers/AuthGuidHelper.js");
  mock.module("../../helpers/index.js", {
    exports: {
      AuthGuidHelper,
      // These tests exercise authGuid, not throttling, so the limiter is stubbed open.
      LoginRateLimiter: {
        getClientIp: () => "1.1.1.1",
        allow: mock.fn(async () => true),
        recordFailure: mock.fn(async () => {}),
        clearFailures: mock.fn(async () => {})
      },
      PublicPersonRateLimiter: { allow: publicPersonAllow },
      UserHelper,
      UserChurchHelper,
      UniqueIdHelper: { shortId: () => "tmpPass", secret: () => "tmpPass" },
      Environment,
      Permissions: { people: { edit: "peopleEdit" }, roles: { edit: "rolesEdit" }, server: { admin: "serverAdmin" } },
      AuditLogHelper,
      MauticHelper: { trackLogin: mock.fn(() => Promise.resolve()), registerUser: mock.fn(() => Promise.resolve()) },
      ChurchHelper: { appendLogos: mock.fn(async () => {}) }
    }
  });
}
// jest's mockReset() in beforeEach: authLogin is recreated there, and the module mock calls through to the current one.
let authLogin = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const AuthenticatedUser: Record<string, unknown> = { login: (...args: unknown[]) => authLogin(...args), loadUserByJwt: mock.fn() };
mock.module("../../auth/index.js", { exports: { AuthenticatedUser } });
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: mock.fn() } } });
const ChurchEmailLimiter = { reserve: mock.fn(async (): Promise<unknown> => ["r1"]), settle: mock.fn(async () => {}) };
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", { exports: { ChurchEmailLimiter } });
// EncryptionHelper is a stub only (MfaHelper imports it; jest gave undefined).
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: (arr: Record<string, unknown>[], k: string, v: unknown) => (arr || []).find((x) => x[k] === v) }, EncryptionHelper: {} } });

const { UserController } = await import("../UserController.js");
const { AuthGuidHelper } = await import("../../helpers/index.js");

// Each repo is a bag of mock functions; some tests add more mocks after the controller is built.
type RepoMocks = Record<string, Record<string, Mock<(...args: never[]) => unknown>>>;
type Result = { status?: number; success?: boolean; obj?: Record<string, unknown> & { authGuid?: string; errors?: string[]; jwt?: string } };
const req = (data: Partial<express.Request>) => data as express.Request;
const res = {} as express.Response;
// register answers validation failures through res.status(...).json(...).
const jsonRes = {} as express.Response;
jsonRes.status = mock.fn(() => jsonRes);
jsonRes.json = mock.fn((o) => o);
const anon = (_req: express.Request, _res: express.Response, action: () => unknown) => action();
const authed = (au: Partial<ApiUser>) => (_req: express.Request, _res: express.Response, action: (au: ApiUser) => unknown) => action(au as ApiUser);

// Backs the mocked repo with a single mutable "row" so loads hand out independent snapshots
// (as separate DB reads would) and consumeAuthGuid arbitrates between them like the real UPDATE.
function userController(initial: User | null) {
  const row: User = initial ? { ...initial } : null;
  const snapshot = async () => (row ? { ...row } : null);
  const repos: RepoMocks = {
    user: {
      loadByAuthGuid: mock.fn(snapshot),
      loadByEmail: mock.fn(snapshot),
      load: mock.fn(snapshot),
      recordLogin: mock.fn(async (id: string, timestamp: Date) => { if (row?.id === id) row.lastLogin = timestamp; }),
      save: mock.fn(async (u: User) => { if (row) Object.assign(row, u); return u; }),
      consumeAuthGuid: mock.fn(async (id: string, expected: string, replacement: string) => {
        if (!row || row.id !== id || row.authGuid !== expected || expected === replacement) return false;
        row.authGuid = replacement;
        return true;
      }),
      loadCount: mock.fn(async () => 1),
      updateVerification: mock.fn(),
      incrementVerificationAttempts: mock.fn(async () => 1),
      clearVerification: mock.fn()
    },
    userChurch: { loadByUserId: mock.fn(), save: mock.fn() },
    person: { searchEmail: mock.fn(async (): Promise<unknown[]> => []) },
    role: { loadAll: mock.fn(async (): Promise<unknown[]> => []) },
    roleMember: { save: mock.fn() },
    userMfa: { isEnabled: mock.fn(async () => false) }
  };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: anon,
    actionWrapper: authed({ id: "u1", churchId: "c1", checkAccess: () => true, email: "admin@b.c" }),
    json: (obj: unknown, status: number) => ({ obj, status }),
    denyAccess: (errors: string[]) => ({ errors, status: 401 }),
    getUserChurches: mock.fn(async () => [{ church: { id: "c1" }, person: { id: "p1" } }])
  });
  return { controller, repos, row };
}

describe("UserController authGuid", () => {
  beforeEach(() => {
    authLogin = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
    authLogin.mock.mockImplementation(async (_c: unknown, user: User) => ({ user: { id: user.id, email: user.email, firstName: user.firstName }, userChurches: [] }));
    Environment.isMailConfigured = true;
  });

  it("logs in once with a guid then rejects reuse", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos, row } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: minted.stored });

    const first = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(first.status, 200);
    assert.equal(AuthGuidHelper.canLogin(row.authGuid), false);
    assert.equal(repos.user.recordLogin.mock.callCount(), 1);
    assert.equal(repos.user.save.mock.callCount(), 0);

    const second = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(second.status, 401);
    assert.equal(authLogin.mock.callCount(), 1);
  });

  it("lets only one of several concurrent logins consume the same guid", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos, row } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: minted.stored });

    // All five load the row before any of them writes, so each sees an unused guid.
    const results = (await Promise.all(Array.from({ length: 5 }, () => controller.login(req({ body: { authGuid: minted.raw } }), res)))) as Result[];

    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 401).length, 4);
    assert.equal(authLogin.mock.callCount(), 1);
    assert.equal(repos.user.consumeAuthGuid.mock.callCount(), 5);
    assert.equal(AuthGuidHelper.canLogin(row.authGuid), false);
  });

  it("marks the guid used before issuing credentials", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos, row } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: minted.stored });
    const order: string[] = [];
    // getMockImplementation(): wrap the existing mock (which keeps the row-backed implementation) in a new one.
    const consume = repos.user.consumeAuthGuid;
    repos.user.consumeAuthGuid = mock.fn(async (...args: never[]) => { order.push("consume"); return consume(...args); });
    authLogin.mock.mockImplementation(async (_c: unknown, u: User) => { order.push("issue"); return { user: { id: u.id } }; });

    const result = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(result.status, 200);
    assert.deepEqual(order, ["consume", "issue"]);
    assert.equal(AuthGuidHelper.parse(row.authGuid)?.loginUsed, true);
  });

  it("awaits the login write before responding", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos, row } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: minted.stored });
    let saved = false;
    repos.user.recordLogin.mock.mockImplementation(async (id: string, timestamp: Date) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(id, row.id);
      row.lastLogin = timestamp;
      saved = true;
    });

    const result = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(saved, true);
    assert.ok(row.lastLogin instanceof Date);
  });

  it("denies login when the guid is consumed by someone else mid-request", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: minted.stored });
    repos.user.consumeAuthGuid.mock.mockImplementation(async () => false);

    const result = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(result.status, 401);
    assert.equal(authLogin.mock.callCount(), 0);
  });

  it("accepts a legacy plaintext guid exactly once", async () => {
    const legacy = "11111111-1111-4111-8111-111111111111";
    const { controller, row } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: legacy });

    const first = await controller.login(req({ body: { authGuid: legacy } }), res) as Result;
    assert.equal(first.status, 200);
    assert.notEqual(row.authGuid, legacy);
    assert.equal(AuthGuidHelper.parse(row.authGuid)?.hash, AuthGuidHelper.hash(legacy));

    const second = await controller.login(req({ body: { authGuid: legacy } }), res) as Result;
    assert.equal(second.status, 401);
    assert.equal(authLogin.mock.callCount(), 1);
  });

  it("still allows setPasswordGuid after the lookup login", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, row } = userController({ id: "u1", email: "a@b.c", authGuid: AuthGuidHelper.markLoginUsed(minted.stored, minted.raw) });
    const result = await controller.setPasswordGuid(req({ body: { authGuid: minted.raw, newPassword: "newpass1" } }), res) as Result;
    assert.equal(result.success, true);
    assert.equal(row.authGuid, "");
  });

  it("rejects an expired guid for login and setPasswordGuid", async () => {
    const minted = AuthGuidHelper.mint();
    const { controller, repos } = userController({ id: "u1", email: "a@b.c", firstName: "A", authGuid: `${AuthGuidHelper.hash(minted.raw)}:${Date.now() - 1}` });
    const login = await controller.login(req({ body: { authGuid: minted.raw } }), res) as Result;
    assert.equal(login.status, 401);
    assert.equal(repos.user.consumeAuthGuid.mock.callCount(), 0);
    const setPw = await controller.setPasswordGuid(req({ body: { authGuid: minted.raw, newPassword: "newpass1" } }), res) as Result;
    assert.equal(setPw.success, false);
  });

  it("verifyCode returns a fresh raw guid and stores the hash", async () => {
    const { controller, repos, row } = userController({ id: "u1", email: "a@b.c", authGuid: "old-standing", verificationCode: bcrypt.hashSync("123456", 10), verificationExpires: new Date(Date.now() + 60000) });
    const result = await controller.verifyCode(req({ body: { email: "a@b.c", code: "123456" } }), res) as Result;
    assert.equal(result.status, 200);
    assert.match(result.obj.authGuid, /^[0-9a-f-]{36}$/i);
    assert.notEqual(row.authGuid, result.obj.authGuid);
    assert.equal(AuthGuidHelper.parse(row.authGuid)?.hash, AuthGuidHelper.hash(result.obj.authGuid));
    assert.ok(repos.user.save.mock.callCount() > 0);
  });

  it("register does not return authGuid when mail is configured", async () => {
    const { controller, repos } = userController(null);
    repos.user.loadByEmail.mock.mockImplementation(async () => null);
    const result = await controller.register(req({ body: { email: "new@b.c", firstName: "N", lastName: "U" } }), jsonRes) as Result;
    assert.equal(result.status, 200);
    assert.ok(!result.obj.authGuid);
    assert.equal(result.obj.mailConfigured, true);
  });

  it("register fakes success for a too-fast submit without sending mail or logging the email", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    UserHelper.sendWelcomeEmail.mock.resetCalls();
    const { controller, repos } = userController(null);
    const result = await controller.register(req({ body: { email: "new@b.c", firstName: "N", lastName: "U", fillMs: 400 } }), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(result.obj.mailConfigured, true);
    assert.equal(UserHelper.sendWelcomeEmail.mock.callCount(), 0);
    assert.equal(repos.user.save.mock.callCount(), 0);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Register: bot rejected", "fillMs=400"]]);
  });

  it("register accepts a human-paced signup even when autofill filled the old honeypot", async () => {
    UserHelper.sendWelcomeEmail.mock.resetCalls();
    const { controller, repos } = userController(null);
    repos.user.save.mock.mockImplementation(async (u: User) => ({ ...u, id: "new1" }));
    await controller.register(req({ body: { email: "new@b.c", firstName: "N", lastName: "U", website: "https://autofilled.example", fillMs: 9000 } }), res);
    assert.ok(UserHelper.sendWelcomeEmail.mock.callCount() > 0);
    assert.ok(repos.user.save.mock.callCount() > 0);
  });

  it("register returns a one-time raw guid when mail is not configured", async () => {
    Environment.isMailConfigured = false;
    const { controller, repos } = userController(null);
    repos.user.loadByEmail.mock.mockImplementation(async () => null);
    let saved: User;
    repos.user.save.mock.mockImplementation(async (u: User) => { saved = u; return { ...u, id: "new1" }; });
    const result = await controller.register(req({ body: { email: "new@b.c", firstName: "N", lastName: "U" } }), jsonRes) as Result;
    assert.equal(result.status, 200);
    assert.match(result.obj.authGuid, /^[0-9a-f-]{36}$/i);
    assert.notEqual(saved.authGuid, result.obj.authGuid);
    assert.equal(AuthGuidHelper.parse(saved.authGuid)?.hash, AuthGuidHelper.hash(result.obj.authGuid));
  });
});

function passwordController(opts: { user?: User | null; guidUser?: User } = {}) {
  const hashed = bcrypt.hashSync("oldpass", 10);
  const user = opts.user === undefined ? { id: "u1", email: "a@b.c", password: hashed } : opts.user;
  const saved: User[] = [];
  const repos = {
    user: {
      load: mock.fn(async () => (user ? { ...user } : null)),
      loadByAuthGuid: mock.fn(async (g: string) => (opts.guidUser && opts.guidUser.authGuid === g ? { ...opts.guidUser } : null)),
      save: mock.fn(async (u: User) => { saved.push({ ...u }); return u; })
    }
  };
  const au = { id: "u1", churchId: "c1" };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    actionWrapper: authed(au),
    actionWrapperAnon: anon,
    json: (obj: unknown, status: number) => ({ obj, status }),
    denyAccess: (errors: string[]) => ({ obj: { errors }, status: 401 })
  });
  return { controller, repos, saved };
}

describe("UserController.updatePassword", () => {
  it("rejects a JWT-only change without currentPassword", async () => {
    const { controller, repos } = passwordController();
    const result = await controller.updatePassword(req({ body: { newPassword: "newpass" } }), res) as Result;
    assert.equal(result.status, 401);
    assert.equal(repos.user.save.mock.callCount(), 0);
  });

  it("rejects a wrong currentPassword", async () => {
    const { controller, repos } = passwordController();
    const result = await controller.updatePassword(req({ body: { newPassword: "newpass", currentPassword: "wrong" } }), res) as Result;
    assert.equal(result.status, 401);
    assert.equal(repos.user.save.mock.callCount(), 0);
  });

  it("changes the password when currentPassword matches", async () => {
    const { controller, repos, saved } = passwordController();
    const result = await controller.updatePassword(req({ body: { newPassword: "newpass", currentPassword: "oldpass" } }), res) as Result;
    assert.equal(result.status, 200);
    assert.ok(repos.user.save.mock.callCount() > 0);
    assert.equal(bcrypt.compareSync("newpass", saved[0].password), true);
    assert.deepEqual(Object.keys(result.obj).sort(), ["email", "firstName", "id", "lastName"]);
    assert.ok(AuditLogHelper.log.mock.callCount() > 0);
  });

  it("invalidates any standing authGuid on password change", async () => {
    const { controller, saved } = passwordController({ user: { id: "u1", email: "a@b.c", password: bcrypt.hashSync("oldpass", 10), authGuid: AuthGuidHelper.mint().stored } });
    const result = await controller.updatePassword(req({ body: { newPassword: "newpass", currentPassword: "oldpass" } }), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(saved[0].authGuid, "");
  });
});

describe("UserController.setPasswordGuid", () => {
  it("resets the password with authGuid and no current password", async () => {
    const guidUser = { id: "u2", email: "b@c.d", authGuid: "reset-guid", password: bcrypt.hashSync("oldpass", 10) };
    const { controller, repos, saved } = passwordController({ guidUser });
    const result = await controller.setPasswordGuid(req({ body: { authGuid: "reset-guid", newPassword: "freshpass" } }), res) as Result;
    assert.equal(result.success, true);
    assert.ok(repos.user.save.mock.callCount() > 0);
    assert.equal(saved[0].authGuid, "");
    assert.equal(bcrypt.compareSync("freshpass", saved[0].password), true);
  });

  it("fails for an unknown authGuid", async () => {
    const { controller, repos } = passwordController();
    const result = await controller.setPasswordGuid(req({ body: { authGuid: "nope", newPassword: "freshpass" } }), res) as Result;
    assert.equal(result.success, false);
    assert.equal(repos.user.save.mock.callCount(), 0);
  });
});

describe("UserController.loadOrCreate", () => {
  beforeEach(() => {
    UserHelper.sendWelcomeEmail.mock.resetCalls();
  });

  // Callers are an admin adding someone to a role, or an anonymous donation form -- in neither case
  // did the person ask for an account, so a "finish creating your account" code is unexpected mail.
  it("provisions a new user without emailing a verification code", async () => {
    const { controller, repos } = userController(null);
    repos.user.save.mock.mockImplementation(async (u: User) => ({ ...u, id: "u9" }));

    const result = await controller.loadOrCreate(req({ body: { userEmail: "new@b.c", firstName: "New", lastName: "User" }, headers: {} }), res) as Result;

    assert.equal(result.status, 200);
    assert.equal(result.obj.isNewUser, true);
    assert.equal(UserHelper.sendWelcomeEmail.mock.callCount(), 0);
    assert.equal(repos.user.updateVerification.mock.callCount(), 0);
  });

  it("still links the new user to a church", async () => {
    const { controller, repos } = userController(null);
    repos.user.save.mock.mockImplementation(async (u: User) => ({ ...u, id: "u9" }));

    await controller.loadOrCreate(req({ body: { userEmail: "new@b.c", firstName: "New", lastName: "User" }, headers: {} }), res);

    assertCalledWith(UserChurchHelper.createForNewUser, "u9", "new@b.c", "c1");
  });

  it("does not email an existing user", async () => {
    const { controller } = userController({ id: "u1", email: "a@b.c", firstName: "A", lastName: "B" });

    const result = await controller.loadOrCreate(req({ body: { userEmail: "a@b.c", firstName: "A", lastName: "B" }, headers: {} }), res) as Result;

    assert.equal(result.status, 200);
    assert.equal(result.obj.isNewUser, false);
    assert.equal(UserHelper.sendWelcomeEmail.mock.callCount(), 0);
  });
});

describe("UserController security scoping", () => {
  function scopedController(user: User | null, perms: unknown[], opts: { inChurch?: boolean } = {}) {
    const { controller, repos } = userController(user);
    repos.userChurch.loadByUserId.mock.mockImplementation(async () => opts.inChurch ? { id: "uc1" } : null);
    repos.roleMember.existsForUser = mock.fn(async () => false);
    // The mocked Permissions are plain strings, so checkAccess receives strings here.
    const au: Partial<ApiUser> = { id: "staff1", churchId: "c1", checkAccess: (p) => perms.includes(p) };
    Object.assign(controller, { actionWrapper: authed(au) });
    return { controller, repos };
  }

  it("blocks church staff from loading a user outside their church by id", async () => {
    const { controller } = scopedController({ id: "u5", email: "x@y.z", firstName: "X", lastName: "Y" }, ["peopleEdit"]);
    const result = await controller.loadOrCreate(req({ body: { userId: "u5" }, headers: {} }), res) as Result;
    assert.equal(result.status, 401);
  });

  it("lets church staff load a user linked to their church by id", async () => {
    const { controller } = scopedController({ id: "u5", email: "x@y.z", firstName: "X", lastName: "Y" }, ["peopleEdit"], { inChurch: true });
    const result = await controller.loadOrCreate(req({ body: { userId: "u5" }, headers: {} }), res) as Result;
    assert.equal(result.status, 200);
    assert.equal(result.obj.firstName, "X");
  });

  it("hides an existing unlinked user's name from church staff looking up by email", async () => {
    const { controller } = scopedController({ id: "u5", email: "x@y.z", firstName: "X", lastName: "Y" }, ["peopleEdit"]);
    const result = await controller.loadOrCreate(req({ body: { userEmail: "x@y.z", firstName: "A", lastName: "B" }, headers: {} }), res) as Result;
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, { id: "u5", email: "x@y.z", isNewUser: false });
  });

  it("rate-limits register per ip", async () => {
    publicPersonAllow.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = scopedController(null, []);
    const result = await controller.register(req({ body: { email: "n@b.c", firstName: "N", lastName: "B" }, headers: {} }), res) as Result;
    assert.equal(result.status, 429);
    assert.equal(repos.user.save.mock.callCount(), 0);
    assert.equal(UserHelper.sendWelcomeEmail.mock.callCount(), 0);
  });

  it("rate-limits checkEmail per ip", async () => {
    publicPersonAllow.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = scopedController(null, []);
    const result = await controller.checkEmail(req({ body: { email: "n@b.c" }, headers: {} }), res) as Result;
    assert.equal(result.status, 429);
    assert.equal(repos.user.loadByEmail.mock.callCount(), 0);
  });

  it("audit-logs server-admin impersonation", async () => {
    AuditLogHelper.log.mock.resetCalls();
    AuthenticatedUser.getUserJwt = mock.fn(() => "jwt");
    const { controller } = scopedController({ id: "u5", email: "x@y.z" }, ["serverAdmin"]);
    const result = await controller.impersonate({ params: { id: "u5" }, headers: {} } as express.Request<{ id: string }>, res) as Result;
    assert.equal(result.obj.jwt, "jwt");
    // toHaveBeenCalledWith(expect.anything(), ..., expect.anything(), "1.1.1.1"); anything() = not null/undefined.
    assert.ok(callArgs(AuditLogHelper.log).some((a) => a.length === 9 && a[0] != null && a[7] != null
      && isDeepStrictEqual(a.slice(1, 7), ["c1", "staff1", "security", "impersonate", "user", "u5"]) && a[8] === "1.1.1.1"));
  });
});

describe("UserController.sendInviteEmail", () => {
  const send = UserHelper.sendInviteEmail;
  beforeEach(() => send.mock.resetCalls());

  async function invite(user: User | null) {
    const { controller, repos, row } = userController(user);
    repos.person.searchEmail.mock.mockImplementation(async () => [{ email: "new@b.c" }]);
    repos.church = { loadById: mock.fn(async () => ({ name: "Grace" })) };
    const result = await controller.sendInviteEmail(req({ body: { email: "new@b.c", personName: "New", contextName: "Staff" }, headers: {} }), res) as Result;
    return { result, repos, row };
  }

  // loadOrCreate gives a brand-new user a random password, so the invite must let them set one.
  it("sends a never-logged-in user a 7-day set-password link", async () => {
    const created = new Date("2026-10-01T00:00:00Z");
    const { result, row } = await invite({ id: "u9", email: "new@b.c", registrationDate: created, lastLogin: created });
    assert.equal(result.status, 200);
    const [, , , , link, label] = send.mock.calls[0].arguments as string[];
    assert.equal(label, "Set Your Password");
    const raw = link.match(/^\/login\?auth=([0-9a-f-]{36})$/)[1];
    const parsed = AuthGuidHelper.parse(row.authGuid);
    assert.equal(parsed.hash, AuthGuidHelper.hash(raw));
    assert.ok(parsed.expires > Date.now() + 6.9 * 24 * 60 * 60 * 1000);
    assert.ok(parsed.expires <= Date.now() + 7 * 24 * 60 * 60 * 1000);
  });

  it("sends a user who has logged in a plain login link", async () => {
    const { row } = await invite({ id: "u9", email: "new@b.c", registrationDate: new Date("2026-10-01T00:00:00Z"), lastLogin: new Date("2026-10-05T00:00:00Z") });
    const [, , , , link, label] = send.mock.calls[0].arguments as string[];
    assert.equal(link, "/login");
    assert.equal(label, "Log In");
    assert.equal(row.authGuid, undefined);
  });

  it("sends someone without an account to the register view", async () => {
    await invite(null);
    const [, , , , link, label] = send.mock.calls[0].arguments as string[];
    assert.equal(link, "/login?action=register");
    assert.equal(label, "Sign Up");
  });

  // Role and group invites are a fixed template. They must send even when the church
  // is not approved for the template-email allowance, and they must not draw on it.
  it("sends the invite without drawing on the church email limit", async () => {
    ChurchEmailLimiter.reserve.mock.resetCalls();
    ChurchEmailLimiter.settle.mock.resetCalls();
    ChurchEmailLimiter.reserve.mock.mockImplementationOnce(async () => null);
    const { result } = await invite(null);
    assert.equal(ChurchEmailLimiter.reserve.mock.callCount(), 0);
    assert.equal(ChurchEmailLimiter.settle.mock.callCount(), 0);
    assert.ok(send.mock.callCount() > 0);
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, { success: true });
  });

  // Prod 2026-11-15: a person record whose address has a space in the domain went to SES,
  // which threw "Domain contains control or whitespace" and the invite answered 500 four times.
  it("answers 400 without sending when the address has whitespace in it", async () => {
    const { controller, repos } = userController(null);
    repos.person.searchEmail.mock.mockImplementation(async () => [{ email: "new@b .c" }]);
    repos.church = { loadById: mock.fn(async () => ({ name: "Grace" })) };
    const res = Object.assign({} as express.Response, { status: mock.fn(function (this: Record<string, unknown>, code: number) { this.code = code; return this; }), json: mock.fn(function (this: Record<string, unknown>) { return this; }) });
    await controller.sendInviteEmail(req({ body: { email: "new@b .c", personName: "New", contextName: "Staff" }, headers: {} }), res);
    assertCalledWith(res.status, 400);
    assert.equal(send.mock.callCount(), 0);
  });
});

describe("UserController.Delete (#1627)", () => {
  function deleteController(soleChurchIds: string[]) {
    const { controller, repos } = userController({ id: "u1" });
    repos.user.delete = mock.fn();
    repos.userChurch.delete = mock.fn();
    repos.roleMember.deleteUser = mock.fn();
    repos.roleMember.loadSoleDomainAdminChurchIds = mock.fn(async () => soleChurchIds);
    repos.church = { loadByIds: mock.fn(async (ids: string[]) => ids.map((id) => ({ id, name: "Grace Church" }))) };
    return { controller, repos };
  }

  it("refuses to delete the only Domain Admin's account and names the church", async () => {
    const { controller, repos } = deleteController(["c1"]);
    const result = await controller.Delete(req({}), res) as Result;
    assert.equal(result.status, 400);
    assert.ok(result.obj.errors[0].includes("Grace Church"));
    assert.equal(repos.user.delete.mock.callCount(), 0);
    assert.equal(repos.userChurch.delete.mock.callCount(), 0);
    assert.equal(repos.roleMember.deleteUser.mock.callCount(), 0);
  });

  it("deletes the account when every church has another Domain Admin", async () => {
    const { controller, repos } = deleteController([]);
    await controller.Delete(req({}), res);
    assertCalledWith(repos.user.delete, "u1");
    assertCalledWith(repos.roleMember.deleteUser, "u1");
  });
});

describe("UserController credential types", () => {
  const badValues: unknown[] = [1, true, [0], ["abc"], { authGuid: 1 }];

  for (const field of ["password", "authGuid", "jwt", "mfaToken", "mfaCode"]) {
    it(`login rejects a ${field} that is not text before any lookup`, async () => {
      for (const value of badValues) {
        const { controller, repos } = userController({ id: "u1", email: "a@b.c" });
        const result = await controller.login(req({ body: { [field]: value } }), res) as Result;
        assert.equal(result.status, 400);
        assert.equal(repos.user.loadByAuthGuid.mock.callCount() + repos.user.loadByEmail.mock.callCount(), 0);
      }
    });
  }

  it("setPasswordGuid rejects a guid that is not text and changes nothing", async () => {
    for (const value of badValues) {
      const { controller, repos } = userController({ id: "u1", email: "a@b.c", authGuid: AuthGuidHelper.mint().stored });
      const result = await controller.setPasswordGuid(req({ body: { authGuid: value, newPassword: "newpass1" } }), res) as Result;
      assert.equal(result.status, 400);
      assert.equal(repos.user.loadByAuthGuid.mock.callCount() + repos.user.save.mock.callCount(), 0);
    }
  });
});

describe("UserController updateEmail", () => {
  function setup(checkAccess: () => boolean = () => false) {
    const built = userController({ id: "u1", email: "old@b.com", firstName: "A" });
    const { controller, repos, row } = built;
    repos.user.loadByEmail = mock.fn(async (email: string) => (email === "taken@b.com" ? { id: "u2", email } : null)) as never;
    repos.user.updateVerification = mock.fn(async (_id: string, code: string, expires: Date) => { Object.assign(row, { verificationCode: code, verificationExpires: expires, verificationAttempts: 0 }); }) as never;
    repos.user.consumeVerification = mock.fn(async (_id: string, expected: string) => { if (row.verificationCode !== expected) return false; row.verificationCode = null; return true; }) as never;
    Object.assign(controller, { actionWrapper: authed({ id: "u1", churchId: "c1", checkAccess } as Partial<ApiUser>), httpContext: { user: { details: { tokenType: "session" } } } });
    const send = async (body: Record<string, string>) => await controller.updateEmail(req({ body }) as never, jsonRes) as Result;
    return { ...built, send };
  }
  const sentCode = () => UserHelper.sendEmailChangeCode.mock.calls.at(-1).arguments[1] as string;
  beforeEach(() => { Environment.isMailConfigured = true; UserHelper.sendEmailChangeCode.mock.resetCalls(); });

  it("only changes the email after the code sent to it comes back", async () => {
    const { send, row } = setup();
    const first = await send({ email: "new@b.com" });
    assert.equal(first.obj.codeSent, true);
    assert.equal(first.obj.email, "old@b.com");
    assert.equal(row.email, "old@b.com");
    assert.equal(UserHelper.sendEmailChangeCode.mock.calls[0].arguments[0], "new@b.com");
    const code = sentCode();
    assert.equal((await send({ email: "new@b.com", code: code === "000000" ? "000001" : "000000" })).status, 400);
    assert.equal((await send({ email: "new@b.com", code })).obj.email, "new@b.com");
    assert.equal(row.email, "new@b.com");
  });

  it("does not let a code confirm a different address", async () => {
    const { send, row } = setup();
    await send({ email: "mine@b.com" });
    assert.equal((await send({ email: "victim@b.com", code: sentCode() })).status, 400);
    assert.equal(row.email, "old@b.com");
  });

  it("refuses a password-reset code, an expired code and a taken address", async () => {
    const { send, row } = setup();
    Object.assign(row, { verificationCode: bcrypt.hashSync("123456", 4), verificationExpires: new Date(Date.now() + 60000) });
    assert.equal((await send({ email: "new@b.com", code: "123456" })).status, 400);
    await send({ email: "new@b.com" });
    row.verificationExpires = new Date(Date.now() - 1000);
    assert.equal((await send({ email: "new@b.com", code: sentCode() })).status, 400);
    assert.equal((await send({ email: "taken@b.com" })).status, 401);
    assert.equal(row.email, "old@b.com");
  });

  it("still lets a server admin correct someone else's address directly", async () => {
    const { send, row, repos } = setup(() => true);
    repos.user.load = mock.fn(async () => ({ id: "u9", email: "x@b.com" })) as never;
    assert.equal((await send({ email: "fixed@b.com", userId: "u9" })).obj.email, "fixed@b.com");
    assert.equal(UserHelper.sendEmailChangeCode.mock.callCount(), 0);
    assert.equal(row.verificationCode, undefined);
  });
});
