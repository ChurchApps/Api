import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Session, Visit, VisitSession } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const days = {};
mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../helpers/index.js", { exports: { SecurityCodeHelper: { generate: () => "ABCD" }, CheckinGateHelper: {}, CheckinTimeZoneHelper: { loadDays: async () => days } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });

const { VisitController } = await import("../VisitController.js");

type JsonResult = { obj: unknown; status: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(perms: string[]) {
  const repos = {
    visit: {
      convertAllToModel: (_c: string, rows: Visit[]) => rows,
      loadActiveTodayByPeople: mock.fn(async (_churchId: string, _personIds: string[]): Promise<Visit[]> => [{ id: "v1", personId: "p1", securityCode: "ABCD" }])
    },
    service: {},
    visitSession: {
      convertAllToModel: (_c: string, rows: VisitSession[]) => rows,
      loadByVisitIds: mock.fn(async (): Promise<VisitSession[]> => [{ id: "vs1", visitId: "v1", sessionId: "sess1" }])
    },
    session: {
      convertAllToModel: (_c: string, rows: Session[]) => rows,
      loadByIds: mock.fn(async (): Promise<Session[]> => [{ id: "sess1", groupId: "g1", serviceTimeId: "st1" }])
    }
  };
  const au = { churchId: "c1", id: "u1", checkAccess: (p: string) => perms.includes(p) };
  const controller = Object.assign(new VisitController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

// ChurchAppsSupport#1557: staffed check-out finds a household's active visits by name instead of by code.
describe("getActive", () => {
  it("rejects callers without check-in or view access", async () => {
    const { controller, repos } = makeController(["e"]);
    const result = (await controller.getActive(asReq({ query: { peopleIds: "p1" } }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.visit.loadActiveTodayByPeople.mock.callCount(), 0);
  });

  it("requires peopleIds", async () => {
    const { controller } = makeController(["c"]);
    const result = (await controller.getActive(asReq({ query: {} }), res)) as JsonResult;
    assert.equal(result.status, 400);
  });

  it("returns today's active visits with ids and sessions for the listed people", async () => {
    const { controller, repos } = makeController(["c"]);
    const result = (await controller.getActive(asReq({ query: { peopleIds: "p1, p2,," } }), res)) as Visit[];
    assertCalledWith(repos.visit.loadActiveTodayByPeople, "c1", ["p1", "p2"], days);
    assert.equal(result[0].id, "v1");
    assert.equal(result[0].visitSessions[0].session.groupId, "g1");
  });
});
