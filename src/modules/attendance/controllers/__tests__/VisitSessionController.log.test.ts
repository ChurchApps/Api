import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Session } from "../../models/index.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e" } }, Environment: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mock.fn(async () => []) }) } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("axios", { exports: { default: { post: mock.fn() } } });

const { VisitSessionController } = await import("../VisitSessionController.js");

type JsonResult = { obj: unknown; status: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController() {
  const repos = { session: { load: mock.fn(async (): Promise<Session | null> => null) }, visit: { loadForSessionPerson: mock.fn() } };
  const au = { churchId: "c1", id: "u1", leaderGroupIds: [] as string[], checkAccess: () => true };
  const controller = Object.assign(new VisitSessionController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

// Production: one 500 "Cannot read properties of undefined (reading '0')" on POST /attendance/visitsessions/log
// from a body with no visitSessions.
describe("VisitSessionController.log", () => {
  for (const [name, body] of [
    ["no visitSessions", { personId: "p1" }],
    ["an empty visitSessions list", { personId: "p1", visitSessions: [] }],
    ["a visit session without a sessionId", { personId: "p1", visitSessions: [{}] }],
    ["no personId", { visitSessions: [{ sessionId: "s1" }] }]
  ] as const) {
    it(`answers 400 for ${name}`, async () => {
      const { controller, repos } = makeController();
      const result = (await controller.log(asReq({ body }), res)) as JsonResult;
      assert.equal(result.status, 400);
      assert.equal(repos.session.load.mock.callCount(), 0);
    });
  }

  it("still answers 404 for an unknown session", async () => {
    const { controller } = makeController();
    const result = (await controller.log(asReq({ body: { personId: "p1", visitSessions: [{ sessionId: "s1" }] } }), res)) as JsonResult;
    assert.equal(result.status, 404);
  });
});
