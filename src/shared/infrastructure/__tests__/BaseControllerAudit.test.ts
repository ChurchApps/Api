// Verifies the default-on audit behavior added to BaseController.actionWrapper.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

mock.module("@churchapps/apihelper", {
  exports: {
  // Minimal stand-in: actionWrapper just invokes the handler with a preset auth user,
  // so we exercise BaseController's audit logic without a live HTTP context.
    CustomBaseController: class {
      protected _au: unknown;
      async actionWrapper(_req: unknown, _res: unknown, fn: (au: unknown) => Promise<unknown>) { return fn(this._au); }
      async actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
    },
    AuthenticatedUser: class {}
  }
});

mock.module("../KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });

mock.module("../RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        auditLog: {
          create: async (log: Created) => {
            if ((globalThis as AuditGlobals).__auditThrow) throw new Error("db down");
            ((globalThis as AuditGlobals).__auditSink ||= []).push(log);
            return log;
          }
        }
      })
    }
  }
});

import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
const { BaseController } = await import("../BaseController.js");

interface Created { module?: string; entityType?: string; action?: string; entityId?: string; details?: string; churchId?: string; userId?: string; }
type AuditGlobals = typeof globalThis & { __auditSink?: Created[]; __auditThrow?: boolean };

function sink(): Created[] { return (globalThis as AuditGlobals).__auditSink; }

function makeController(moduleName: string, au: Partial<AuthenticatedUser>) {
  class TestController extends BaseController {
    constructor() { super(moduleName); (this as this & { _au: unknown })._au = au; }
  }
  return new TestController();
}

const au = { churchId: "ch1", id: "u1" };
const baseReq = { headers: {}, socket: {}, params: {}, query: {} };
const mockReq = (over: Partial<Request>) => ({ ...baseReq, ...over }) as Request;
const res = {} as Response;

beforeEach(() => {
  (globalThis as AuditGlobals).__auditSink = [];
  (globalThis as AuditGlobals).__auditThrow = false;
});

describe("BaseController audit", () => {
  it("logs a row with module/entityType/details for a POST save", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, body: [{ id: "p1", firstName: "Alice" }] });
    await ctrl.actionWrapper(req, res, async () => [{ id: "p1" }]);

    assert.equal(sink().length, 1);
    assert.equal(sink()[0].module, "membership");
    assert.equal(sink()[0].entityType, "person");
    assert.equal(sink()[0].action, "person_saved");
    assert.equal(sink()[0].entityId, "p1");
    const details = JSON.parse(sink()[0].details as string);
    assert.equal(details.after.firstName, "Alice");
  });

  it("does not log for GET requests", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "GET", baseUrl: "/membership/people", path: "/", route: { path: "/" } });
    await ctrl.actionWrapper(req, res, async () => [{ id: "p1" }]);
    assert.equal(sink().length, 0);
  });

  it("does not log opt-out (firehose) routes", async () => {
    const ctrl = makeController("attendance", au);
    const req = mockReq({ method: "POST", baseUrl: "/attendance/visits", path: "/", route: { path: "/" }, body: [{ id: "v1" }] });
    await ctrl.actionWrapper(req, res, async () => [{ id: "v1" }]);
    assert.equal(sink().length, 0);
  });

  for (const [moduleName, baseUrl, routePath] of [
    ["membership", "/membership/people", "/advancedSearch"],
    ["membership", "/membership/people", "/search"],
    ["membership", "/membership/churches", "/search"],
    ["content", "/content/stock", "/search"]
  ]) {
    it(`does not log read-only search POSTs (${moduleName} ${baseUrl}${routePath})`, async () => {
      const ctrl = makeController(moduleName, au);
      const req = mockReq({ method: "POST", baseUrl, path: routePath, route: { path: routePath }, body: [{ field: "displayName", operator: "contains", value: "Donald" }] });
      await ctrl.actionWrapper(req, res, async () => [{ id: "p1" }]);
      assert.equal(sink().length, 0);
    });
  }

  it("still logs person saves alongside the search opt-outs", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", path: "/membership/people", route: { path: "/membership/people" }, body: [{ id: "p1", firstName: "Alice" }] });
    await ctrl.actionWrapper(req, res, async () => [{ id: "p1" }]);
    assert.equal(sink().length, 1);
    assert.equal(sink()[0].action, "person_saved");
  });

  it("returns normally even when the audit insert fails", async () => {
    (globalThis as AuditGlobals).__auditThrow = true;
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, body: [{ id: "p1" }] });
    const result = await ctrl.actionWrapper(req, res, async () => [{ id: "p1", ok: true }]);
    assert.deepEqual(result, [{ id: "p1", ok: true }]);
  });

  it("does not log when the handler returns a 4xx result", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, body: [{ id: "p1" }] });
    await ctrl.actionWrapper(req, res, async () => ({ json: {}, statusCode: 401 }));
    assert.equal(sink().length, 0);
  });

  it("emits one row per touched id on bulk endpoints", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/bulk-delete", route: { path: "/bulk-delete" }, body: { personIds: ["p1", "p2"] } });
    await ctrl.actionWrapper(req, res, async () => ({ json: { success: true, deletedIds: ["p1", "p2"], count: 2 }, statusCode: 200 }));
    assert.equal(sink().length, 2);
    assert.deepEqual(sink().map((c) => c.entityId), ["p1", "p2"]);
    assert.equal(sink().every((c) => c.action === "person_deleted"), true);
  });

  it("derives module/entityType/action for an unregistered sub-route", async () => {
    const ctrl = makeController("doing", au);
    const req = mockReq({ method: "POST", baseUrl: "/doing/tasks", path: "/t1/move", route: { path: "/:id/move" }, params: { id: "t1" }, body: { position: 3 } });
    await ctrl.actionWrapper(req, res, async () => ({ id: "t1" }));
    assert.equal(sink().length, 1);
    assert.equal(sink()[0].module, "doing");
    assert.equal(sink()[0].entityType, "task");
    assert.equal(sink()[0].action, "task_post:/:id/move");
  });

  it("audits anonymous mutations only on sensitive routes and redacts secrets", async () => {
    const ctrl = makeController("giving", au);
    const req = mockReq({ method: "POST", baseUrl: "/giving/donate", path: "/charge", route: { path: "/charge" }, body: { churchId: "ch9", token: "secret-nonce", amount: 25 } });
    await ctrl.actionWrapperAnon(req, res, async () => ({ id: "d1" }));
    assert.equal(sink().length, 1);
    assert.equal(sink()[0].userId, "anonymous");
    assert.equal(sink()[0].churchId, "ch9");
    const details = JSON.parse(sink()[0].details as string);
    assert.equal(details.after.token, "[redacted]");
  });

  it("does not audit anonymous mutations on non-sensitive routes", async () => {
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/forms", path: "/public/email", route: { path: "/public/email" }, body: { x: 1 } });
    await ctrl.actionWrapperAnon(req, res, async () => ({ id: "f1" }));
    assert.equal(sink().length, 0);
  });

  for (const routePath of ["/updatePassword", "/updateEmail", "/mfa/enable", "/mfa/disable", "/mfa/reset/:userId"]) {
    it(`leaves ${routePath} to its own security row`, async () => {
      const ctrl = makeController("membership", au);
      const path = "/membership/users" + routePath;
      await ctrl.actionWrapper(mockReq({ method: "POST", path, route: { path }, body: { currentPassword: "old-pw", newPassword: "new-pw", code: "123456" } }), res, async () => ({}));
      assert.equal(sink().length, 0);
    });
  }

  it("logs other account routes without the body", async () => {
    const ctrl = makeController("membership", au);
    const path = "/membership/users/updateOptedOut";
    await ctrl.actionWrapper(mockReq({ method: "POST", path, route: { path }, body: { personId: "p1", optedOut: true, password: "x", email: "a@b.c" } }), res, async () => ({}));
    assert.equal(sink().length, 1);
    assert.equal(sink()[0].userId, "u1");
    assert.equal(sink()[0].action, "user_post:/updateOptedOut");
    assert.deepEqual(JSON.parse(sink()[0].details), { after: { personId: "p1", optedOut: true } });
  });
});
