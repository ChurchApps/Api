import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Headcount } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", view: "v" } } } });

const { HeadcountController } = await import("../HeadcountController.js");

type JsonResult = { obj: unknown; status: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(access: (perm: string) => boolean = () => true) {
  const repos = {
    headcount: {
      convertAllToModel: (_c: string, rows: Headcount[]) => rows,
      convertToModel: (_c: string, row: Headcount) => row,
      save: mock.fn(async (h: Headcount) => { if (!h.id) h.id = "hc1"; return h; }),
      delete: mock.fn(),
      load: mock.fn(async (): Promise<Headcount> => ({ id: "hc1", value: 5 })),
      loadAll: mock.fn(async (): Promise<Headcount[]> => [{ id: "hc1", value: 5 }]),
      loadByServiceTimeId: mock.fn(async (): Promise<Headcount[]> => []),
      loadByGroupId: mock.fn(async (): Promise<Headcount[]> => [])
    }
  };
  const au = { churchId: "c1", id: "u1", personId: "p1", checkAccess: access };
  const controller = Object.assign(new HeadcountController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("HeadcountController.save", () => {
  it("stamps churchId and enteredBy on new rows and coerces value to a number", async () => {
    const { controller, repos } = makeController();
    const result = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", headcountDate: "2026-09-06", value: "120" }] }), res)) as Headcount[];
    assert.equal(repos.headcount.save.mock.callCount(), 1);
    const saved = repos.headcount.save.mock.calls[0].arguments[0];
    assert.equal(saved.churchId, "c1");
    assert.equal(saved.enteredBy, "p1");
    assert.equal(saved.value, 120);
    assert.equal(result[0].id, "hc1");
  });

  it("does not overwrite enteredBy when updating an existing row", async () => {
    const { controller, repos } = makeController();
    await controller.save(asReq({ body: [{ id: "hc9", serviceTimeId: "st1", headcountDate: "2026-09-06", value: 80, enteredBy: "orig" }] }), res);
    assert.equal(repos.headcount.save.mock.calls[0].arguments[0].enteredBy, "orig");
  });

  it("rejects negative and non-integer values with 400 and saves nothing", async () => {
    const { controller, repos } = makeController();
    const neg = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", headcountDate: "2026-09-06", value: -1 }] }), res)) as JsonResult;
    const frac = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", headcountDate: "2026-09-06", value: 1.5 }] }), res)) as JsonResult;
    const text = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", headcountDate: "2026-09-06", value: "lots" }] }), res)) as JsonResult;
    assert.equal(neg.status, 400);
    assert.equal(frac.status, 400);
    assert.equal(text.status, 400);
    assert.equal(repos.headcount.save.mock.callCount(), 0);
  });

  it("requires a date and at least one of service, service time or group", async () => {
    const { controller, repos } = makeController();
    const noDate = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", value: 10 }] }), res)) as JsonResult;
    const noTarget = (await controller.save(asReq({ body: [{ headcountDate: "2026-09-06", value: 10 }] }), res)) as JsonResult;
    assert.equal(noDate.status, 400);
    assert.equal(noTarget.status, 400);
    assert.equal(repos.headcount.save.mock.callCount(), 0);
  });

  it("returns 401 without attendance edit permission", async () => {
    const { controller, repos } = makeController((perm) => perm !== "e");
    const result = (await controller.save(asReq({ body: [{ serviceTimeId: "st1", headcountDate: "2026-09-06", value: 10 }] }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.headcount.save.mock.callCount(), 0);
  });
});

describe("HeadcountController reads and deletes", () => {
  it("lists all headcounts for the church by default", async () => {
    const { controller, repos } = makeController();
    const result = await controller.getAll(asReq({ query: {} }), res);
    assertCalledWith(repos.headcount.loadAll, "c1");
    assert.deepEqual(result, [{ id: "hc1", value: 5 }]);
  });

  it("filters by serviceTimeId when given", async () => {
    const { controller, repos } = makeController();
    await controller.getAll(asReq({ query: { serviceTimeId: "st1" } }), res);
    assertCalledWith(repos.headcount.loadByServiceTimeId, "c1", "st1");
    assert.equal(repos.headcount.loadAll.mock.callCount(), 0);
  });

  it("returns 401 for reads without attendance view permission", async () => {
    const { controller } = makeController((perm) => perm !== "v");
    const result = (await controller.getAll(asReq({ query: {} }), res)) as JsonResult;
    assert.equal(result.status, 401);
  });

  it("deletes scoped to the church", async () => {
    const { controller, repos } = makeController();
    await controller.delete("hc1", asReq({}), res);
    assertCalledWith(repos.headcount.delete, "c1", "hc1");
  });
});

describe("HeadcountController.get", () => {
  // Prod 2026-11-24: GET /attendance/headcounts/<unknown id> read .id of the null row and answered 500.
  it("answers 404 for an id that is not in the church", async () => {
    const { controller, repos } = makeController();
    repos.headcount.load.mock.mockImplementationOnce(async () => null);
    const result = (await controller.get("missing", asReq({}), res)) as JsonResult;
    assert.equal(result.status, 404);
  });
});
