// Verifies X-Batch-Id (explicit batch) handling and implicit bulk batches in actionWrapper.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    CustomBaseController: class {
      protected _au: unknown;
      async actionWrapper(_req: unknown, _res: unknown, fn: (au: unknown) => Promise<unknown>) { return fn(this._au); }
      async actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
      json(obj: unknown, statusCode: number) { return { json: obj, statusCode }; }
    },
    AuthenticatedUser: class {}
  }
});

type Row = Record<string, unknown>;
interface FakeQuery {
  selectAll: () => FakeQuery;
  select: () => FakeQuery;
  set: () => FakeQuery;
  values: () => FakeQuery;
  where: () => FakeQuery;
  execute: () => Promise<Row[]>;
  executeTakeFirst: () => Promise<Row | undefined>;
}

let dbRows: Row[] = [];
let dbThrows = false;
function chain(): FakeQuery {
  const c: FakeQuery = {
    selectAll: () => c,
    select: () => c,
    set: () => c,
    values: () => c,
    where: () => c,
    execute: async () => { if (dbThrows) throw new Error("snapshot fail"); return dbRows; },
    executeTakeFirst: async () => { if (dbThrows) throw new Error("snapshot fail"); return dbRows[0]; }
  };
  return c;
}
mock.module("../KyselyPool.js", { exports: { KyselyPool: { getDb: () => ({ selectFrom: chain, deleteFrom: chain, updateTable: chain, insertInto: chain }) } } });

let batchRecord: Partial<Batch> | null = null;
mock.module("../RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        auditLog: { create: async (log: Created) => { ((globalThis as SinkGlobals).__sink ||= []).push(log); return log; } },
        batch: { load: async () => batchRecord }
      })
    }
  }
});

import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Batch } from "../../../modules/membership/models/index.js";
const { BaseController } = await import("../BaseController.js");

interface Created { batchId?: string; details?: string }
type SinkGlobals = typeof globalThis & { __sink?: Created[] };
type JsonResult = { json: unknown; statusCode: number };

function sink(): Created[] { return (globalThis as SinkGlobals).__sink; }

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
  (globalThis as SinkGlobals).__sink = [];
  dbRows = [];
  dbThrows = false;
  batchRecord = null;
});

describe("actionWrapper explicit batch (X-Batch-Id)", () => {
  it("snapshots before-images and tags the audit row with batchId + before/after", async () => {
    batchRecord = { id: "b1", churchId: "ch1", status: "open" };
    dbRows = [{ id: "p1", churchId: "ch1", firstName: "Old" }];
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, headers: { "x-batch-id": "b1" }, body: [{ id: "p1", firstName: "New" }] });
    let ran = false;
    await ctrl.actionWrapper(req, res, async () => { ran = true; return [{ id: "p1" }]; });

    assert.equal(ran, true);
    assert.equal(sink().length, 1);
    assert.equal(sink()[0].batchId, "b1");
    const details = JSON.parse(sink()[0].details);
    assert.equal(details.op, "update");
    assert.equal(details.before.firstName, "Old");
    assert.equal(details.after.firstName, "New");
  });

  it("marks a row absent from the snapshot as a create", async () => {
    batchRecord = { id: "b1", churchId: "ch1", status: "open" };
    dbRows = [];
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, headers: { "x-batch-id": "b1" }, body: [{ firstName: "New" }] });
    await ctrl.actionWrapper(req, res, async () => [{ id: "pNew" }]);

    assert.equal(sink().length, 1);
    const details = JSON.parse(sink()[0].details);
    assert.equal(details.op, "create");
    assert.equal(details.before, null);
  });

  it("returns 403 and does not run the action for a closed/invalid batch", async () => {
    batchRecord = { id: "b1", churchId: "ch1", status: "completed" };
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, headers: { "x-batch-id": "b1" }, body: [{ id: "p1" }] });
    let ran = false;
    const result = await ctrl.actionWrapper(req, res, async () => { ran = true; return [{ id: "p1" }]; });

    assert.equal(ran, false);
    assert.equal((result as JsonResult).statusCode, 403);
    assert.equal(sink().length, 0);
  });

  it("returns 400 for a batch-mode request on a route with no dbModule/table", async () => {
    batchRecord = { id: "b1", churchId: "ch1", status: "open" };
    const ctrl = makeController("doing", au);
    const req = mockReq({ method: "POST", baseUrl: "/doing/tasks", path: "/", route: { path: "/" }, headers: { "x-batch-id": "b1" }, body: [{ id: "t1" }] });
    let ran = false;
    const result = await ctrl.actionWrapper(req, res, async () => { ran = true; return [{ id: "t1" }]; });

    assert.equal(ran, false);
    assert.equal((result as JsonResult).statusCode, 400);
  });

  it("fails the request (500) with no writes when the snapshot read fails", async () => {
    batchRecord = { id: "b1", churchId: "ch1", status: "open" };
    dbThrows = true;
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/", route: { path: "/" }, headers: { "x-batch-id": "b1" }, body: [{ id: "p1", firstName: "New" }] });
    let ran = false;
    const result = await ctrl.actionWrapper(req, res, async () => { ran = true; return [{ id: "p1" }]; });

    assert.equal(ran, false);
    assert.equal((result as JsonResult).statusCode, 500);
    assert.equal(sink().length, 0);
  });
});

describe("actionWrapper implicit bulk batch", () => {
  it("tags bulk audit rows with the batchId returned in the payload and captures before-images", async () => {
    dbRows = [{ id: "p1", churchId: "ch1", firstName: "A" }, { id: "p2", churchId: "ch1", firstName: "B" }];
    const ctrl = makeController("membership", au);
    const req = mockReq({ method: "POST", baseUrl: "/membership/people", path: "/bulk-delete", route: { path: "/bulk-delete" }, body: { personIds: ["p1", "p2"] } });
    await ctrl.actionWrapper(req, res, async () => ({ json: { success: true, deletedIds: ["p1", "p2"], count: 2, batchId: "b9" }, statusCode: 200 }));

    assert.equal(sink().length, 2);
    assert.equal(sink().every((c) => c.batchId === "b9"), true);
    const first = JSON.parse(sink()[0].details);
    assert.equal(first.before.firstName, "A");
  });
});

describe("resolveUndoConfig registry coverage", () => {
  it("resolves the import-target entries added for B1Transfer", async () => {
    assertObjectContains(BaseController.resolveUndoConfig("membership", "household"), { dbModule: "membership", table: "households" });
    assertObjectContains(BaseController.resolveUndoConfig("attendance", "serviceTime"), { dbModule: "attendance", table: "serviceTimes" });
    assertObjectContains(BaseController.resolveUndoConfig("giving", "fundDonation"), { dbModule: "giving", table: "fundDonations" });
    assertObjectContains(BaseController.resolveUndoConfig("giving", "donationBatch"), { dbModule: "giving", table: "donationBatches" });
  });

  it("does not resolve opt-out or unregistered entity types", async () => {
    assert.equal(BaseController.resolveUndoConfig("attendance", "visit"), undefined);
    assert.equal(BaseController.resolveUndoConfig("doing", "task"), undefined);
  });
});
