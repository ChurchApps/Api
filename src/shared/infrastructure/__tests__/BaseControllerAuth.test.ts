// Verifies BaseController.actionWrapperAuth rejects callers with no valid JWT.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
  // Minimal stand-in: actionWrapper invokes the handler with a preset auth user, mirroring
  // what the real one does when the request carries no (or an invalid) token.
    CustomBaseController: class {
      protected _au: unknown;
      async actionWrapper(_req: unknown, _res: unknown, fn: (au: unknown) => Promise<unknown>) { return fn(this._au); }
      async actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
      json(obj: unknown, statusCode: number) { return { json: obj, statusCode }; }
    },
    AuthenticatedUser: class {}
  }
});

mock.module("../KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({}) } } });

import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
const { BaseController } = await import("../BaseController.js");
const { MissingChurchScope } = await import("../demo/MissingChurchScope.js");

function makeController(au: Partial<AuthenticatedUser>, requiresChurch = false) {
  class TestController extends BaseController {
    protected override readonly requiresChurch = requiresChurch;
    constructor() { super("commons"); (this as this & { _au: unknown })._au = au; }
  }
  return new TestController();
}

const req = { headers: {}, socket: {}, params: {}, query: {}, method: "GET", baseUrl: "/commons/assets", path: "/mine", route: { path: "/mine" } } as Request;
const res = {} as Response;

describe("BaseController.actionWrapperAuth", () => {
  it("401s without running the handler when the principal has no id", async () => {
    const handler = mock.fn(async () => ({ secret: true }));
    const ctrl = makeController({ id: "", checkAccess: () => false });
    const result = await ctrl.actionWrapperAuth(req, res, handler);
    assert.deepEqual(result, { json: { errors: ["Sign in required"] }, statusCode: 401 });
    assert.equal(handler.mock.callCount(), 0);
  });

  it("runs the handler with the authenticated user when a principal is present", async () => {
    const au = { id: "u1", churchId: "ch1", checkAccess: () => false };
    const handler = mock.fn(async (a: AuthenticatedUser) => ({ id: a.id }));
    const ctrl = makeController(au);
    assert.deepEqual(await ctrl.actionWrapperAuth(req, res, handler), { id: "u1" });
    assertCalledWith(handler, au);
  });
});

describe("BaseController selected church actions", () => {
  it("requires both a user and a selected church, even when a church is supplied in the request", async () => {
    const handler = mock.fn(async () => ({ secret: true }));
    const claimed = { ...req, headers: { "x-church-id": "ch1" }, query: { churchId: "ch1" }, body: { churchId: "ch1" } } as Request;
    for (const au of [{}, { id: "u1" }, { id: "u1", churchId: "0" }, { churchId: "ch1" }]) {
      const ctrl = makeController(au, true);
      assert.deepEqual(await ctrl.actionWrapper(claimed, res, handler), { json: { errors: ["Sign in to a church"] }, statusCode: 401 });
    }
    assert.equal(handler.mock.callCount(), 0);
  });

  // Production log: an expired or church-less token on a church route returned 500, so clients never signed in again.
  it("asks for sign in when a caller without a church reaches church data", async () => {
    const query = async () => { throw new MissingChurchScope(); };
    for (const au of [{}, { id: "u1" }]) {
      assert.deepEqual(await makeController(au).actionWrapper(req, res, query), { json: { errors: ["Sign in to a church"] }, statusCode: 401 });
    }
  });

  it("keeps the failure when the caller has a church, on public routes, and for any other error", async () => {
    const query = async () => { throw new MissingChurchScope(); };
    await assert.rejects(makeController({ id: "u1", churchId: "ch1" }).actionWrapper(req, res, query), /requires an assigned church/);
    await assert.rejects(makeController({}).actionWrapperAnon(req, res, query), /requires an assigned church/);
    await assert.rejects(makeController({}).actionWrapper(req, res, async () => { throw new Error("other"); }), /other/);
  });

  it("still accepts a user token without church scope on global actions", async () => {
    const ctrl = makeController({ id: "u1" });
    assert.deepEqual(await ctrl.actionWrapperAuth(req, res, async au => ({ id: au.id })), { id: "u1" });
  });
});
