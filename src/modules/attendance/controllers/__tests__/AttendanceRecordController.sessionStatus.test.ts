import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AttendanceSessionStatusRow } from "../../repositories/AttendanceRepo.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { view: "v", viewSummary: "vs" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mock.fn(async () => []) }) } });

const { AttendanceRecordController } = await import("../AttendanceRecordController.js");

type JsonResult = { obj: unknown; status: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(access: (perm: string) => boolean = () => true) {
  const repos = {
    attendance: {
      loadSessionStatus: mock.fn(async (..._args: unknown[]): Promise<AttendanceSessionStatusRow[]> => [
        { groupId: "g1", sessionId: "s1", attendanceCount: "3" },
        { groupId: "g2", sessionId: null, attendanceCount: 0 }
      ])
    }
  };
  const au = { churchId: "c1", checkAccess: access };
  const controller = Object.assign(new AttendanceRecordController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("AttendanceRecordController.sessionStatus", () => {
  it("returns each group's session and attendance count for the service time and date", async () => {
    const { controller, repos } = makeController();
    const result = await controller.sessionStatus(asReq({ query: { serviceTimeId: "st1", date: "2026-09-27" } }), res);
    assertCalledWith(repos.attendance.loadSessionStatus, "c1", "st1", "2026-09-27");
    assert.deepEqual(result, [
      { groupId: "g1", sessionId: "s1", attendanceCount: 3 },
      { groupId: "g2", sessionId: null, attendanceCount: 0 }
    ]);
  });

  it("requires attendance view access", async () => {
    const { controller, repos } = makeController((perm) => perm !== "v");
    const result = (await controller.sessionStatus(asReq({ query: { serviceTimeId: "st1", date: "2026-09-27" } }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.attendance.loadSessionStatus.mock.callCount(), 0);
  });

  it("rejects a missing service time or a malformed date with 400", async () => {
    const { controller, repos } = makeController();
    const noSt = (await controller.sessionStatus(asReq({ query: { date: "2026-09-27" } }), res)) as JsonResult;
    const badDate = (await controller.sessionStatus(asReq({ query: { serviceTimeId: "st1", date: "9/27/2026" } }), res)) as JsonResult;
    assert.equal(noSt.status, 400);
    assert.equal(badDate.status, 400);
    assert.equal(repos.attendance.loadSessionStatus.mock.callCount(), 0);
  });
});
