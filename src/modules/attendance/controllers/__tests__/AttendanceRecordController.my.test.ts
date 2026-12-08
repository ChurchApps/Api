import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { callArgs } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { view: "v", viewSummary: "vs" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mock.fn(async () => []) }) } });

const { AttendanceRecordController } = await import("../AttendanceRecordController.js");

// The DB returns a Date for visitDate; a string keeps the expected output readable.
type PersonRow = { visitDate: string; serviceName: string; groupId: string };
type TestAu = { churchId: string; personId?: string; checkAccess: (perm: string) => boolean };
type JsonResult = { obj: unknown; status: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(au: TestAu) {
  const repos = {
    attendance: {
      loadForPerson: mock.fn(async (_churchId: string, _personId: string, _since?: Date): Promise<PersonRow[]> => [{ visitDate: "2026-10-18", serviceName: "Sunday Morning Service", groupId: "g1" }]),
      convertAllToModel: mock.fn((_c: string, rows: PersonRow[]) => rows.map((r) => ({ visitDate: r.visitDate, groupId: r.groupId, service: { name: r.serviceName } })))
    }
  };
  const controller = Object.assign(new AttendanceRecordController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (au: TestAu) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("AttendanceRecordController.my", () => {
  it("returns the caller's own last 12 months of attendance without attendance view access", async () => {
    const { controller, repos } = makeController({ churchId: "c1", personId: "me", checkAccess: () => false });
    const result = await controller.my(asReq({ query: { personId: "someoneElse" } }), res);
    assert.ok(callArgs(repos.attendance.loadForPerson).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "me" && a[2] instanceof Date));
    const since: Date = repos.attendance.loadForPerson.mock.calls[0].arguments[2];
    const days = (Date.now() - since.getTime()) / 86400000;
    assert.ok(days > 360);
    assert.ok(days < 370);
    assert.deepEqual(result, [{ visitDate: "2026-10-18", groupId: "g1", service: { name: "Sunday Morning Service" } }]);
  });

  it("rejects a caller who isn't linked to a person", async () => {
    const { controller, repos } = makeController({ churchId: "c1", checkAccess: () => true });
    const result = (await controller.my(asReq({ query: {} }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.attendance.loadForPerson.mock.callCount(), 0);
  });
});

describe("AttendanceRecordController.load", () => {
  // Prod 2026-11-24: GET /attendance/attendancerecords with no personId mapped over a null result and answered 500.
  it("answers 400 when personId is missing", async () => {
    const { controller, repos } = makeController({ churchId: "c1", personId: "me", checkAccess: () => true });
    const result = (await controller.load(asReq({ query: {} }), res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.attendance.loadForPerson.mock.callCount(), 0);
  });
});
