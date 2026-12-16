import "reflect-metadata";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { ValidationChain } from "express-validator";
import { METADATA_KEY } from "inversify-express-utils";
import { callArgs } from "../../../../__tests__/assertHelpers.js";
import type { User } from "../../models/index.js";

// express-validator is real here: the defect is in what the route's sanitizers do to the typed address.
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
{
  const compare = mock.fn(async () => true);
  const hashSync = mock.fn(() => "hashed");
  mock.module("bcryptjs", { exports: { default: { compare, hashSync, compareSync: mock.fn() }, compare, hashSync } });
}
mock.module("../../auth/index.js", { exports: { AuthenticatedUser: { login: mock.fn(), loadUserByJwt: mock.fn() } } });
{
  const { LoginRateLimiter } = await import("../../helpers/LoginRateLimiter.js");
  mock.module("../../helpers/index.js", {
    exports: {
      LoginRateLimiter,
      PublicPersonRateLimiter: { allow: mock.fn(async () => true) },
      AuthGuidHelper: { mint: () => ({ raw: "raw-guid", stored: "stored-guid" }) },
      UserHelper: { sendForgotEmail: mock.fn(async (..._args: unknown[]) => {}) },
      UserChurchHelper: {},
      UniqueIdHelper: { shortId: () => "tmp" },
      Environment: { currentEnvironment: "test", isMailConfigured: true },
      Permissions: { server: { admin: "serverAdmin" } },
      AuditLogHelper: { getClientIp: mock.fn(() => "1.1.1.1"), log: mock.fn() },
      MauticHelper: {},
      ChurchHelper: {}
    }
  });
}
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
// EncryptionHelper is a stub only (MfaHelper imports it; jest gave undefined).
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: () => null, getAll: () => [] }, EncryptionHelper: {} } });

const { UserController } = await import("../UserController.js");
const { UserHelper } = await import("../../helpers/index.js");
const sendForgotEmail = UserHelper.sendForgotEmail as unknown as ReturnType<typeof mock.fn<(...args: unknown[]) => Promise<void>>>;

// toHaveBeenCalledWith(email, expect.any(String), undefined, undefined)
const assertForgotEmailSentTo = (email: string) =>
  assert.ok(callArgs(sendForgotEmail).some(a => typeof a[1] === "string" && isDeepStrictEqual(a, [email, a[1], undefined, undefined])), `expected sendForgotEmail(${email}, <string>, undefined, undefined), got ${JSON.stringify(callArgs(sendForgotEmail))}`);

type RouteMethod = "forgotPassword" | "verifyCode" | "checkEmail";
// The slice of inversify's controller-method metadata this test reads; these routes' middleware are validation chains.
interface RouteMetadata { key: string; middleware: ValidationChain[] }

// Accounts created by a staff invite or Google/Microsoft sign-in keep the address as typed.
function controllerWithUser(storedEmail: string) {
  const stored: User = { id: "u1", email: storedEmail, verificationCode: "hash", verificationExpires: new Date(Date.now() + 60000) };
  const repos = {
    user: {
      loadByEmail: mock.fn(async (email: string) => (email === storedEmail ? stored : null)),
      save: mock.fn(async (u: User) => u),
      updateVerification: mock.fn(async () => {}),
      incrementVerificationAttempts: mock.fn(async () => 1),
      clearVerification: mock.fn(async () => {})
    },
    loginAttempt: { exceedsLimit: mock.fn(async () => false), increment: mock.fn(async () => {}), clear: mock.fn(async () => {}) }
  };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status }),
    error: (errors: string[]) => ({ obj: { errors }, status: 500 })
  });
  return { controller, repos };
}

// Runs the route's express-validator chain on the body, then the handler, like the router does.
async function callRoute(controller: UserController, method: RouteMethod, body: Record<string, string>) {
  const routes = Reflect.getMetadata(METADATA_KEY.controllerMethod, UserController) as RouteMetadata[];
  const route = routes.find((r) => r.key === method);
  const req = { body: { ...body }, headers: {}, socket: { remoteAddress: "1.1.1.1" } } as express.Request;
  for (const mw of route.middleware) await mw.run(req);
  return controller[method](req, {} as express.Response);
}

describe("password reset looks up the account by the address as typed", () => {
  beforeEach(() => sendForgotEmail.mock.resetCalls());

  for (const email of ["jane+church@gmail.com", "jane@googlemail.com", "bob+b1@outlook.com"]) {
    it(`emails a reset code to ${email}`, async () => {
      const { controller } = controllerWithUser(email);
      const result = await callRoute(controller, "forgotPassword", { userEmail: email });
      assert.deepEqual(result, { obj: { emailed: true }, status: 200 });
      assertForgotEmailSentTo(email);
    });
  }

  it("accepts the code for a plus-tagged address", async () => {
    const { controller } = controllerWithUser("jane+church@gmail.com");
    const result = await callRoute(controller, "verifyCode", { email: "jane+church@gmail.com", code: "123456" });
    assert.deepEqual(result, { obj: { authGuid: "raw-guid" }, status: 200 });
  });

  it("reports a plus-tagged address as existing", async () => {
    const { controller } = controllerWithUser("jane+church@gmail.com");
    const result = await callRoute(controller, "checkEmail", { email: "Jane+Church@gmail.com" });
    assert.deepEqual(result, { obj: { exists: true, peopleMatches: [] }, status: 200 });
  });

  it("still finds a canonical account when the member types a plus-tag", async () => {
    const { controller } = controllerWithUser("jane@gmail.com");
    await callRoute(controller, "forgotPassword", { userEmail: "jane+church@gmail.com" });
    assertForgotEmailSentTo("jane@gmail.com");
  });
});
