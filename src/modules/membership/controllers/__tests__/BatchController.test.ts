import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Batch } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { server: { admin: "serverAdmin" }, settings: { edit: "settingsEdit" } } } });
mock.module("../../models/index.js", { exports: { Batch: class {} } });
const undoMock = mock.fn(async (..._args: unknown[]) => ({ restored: 2, skippedConflicts: [] as string[], failed: [] as string[], status: "undone" }));
mock.module("../../../../shared/infrastructure/index.js", { exports: { BatchUndoHelper: { undo: (...a: unknown[]) => undoMock(...a) } } });

const { BatchController } = await import("../BatchController.js");

type JsonResult = { obj: unknown; status: number };
type MakeOpts = { batch?: Batch; rows?: unknown[]; userId?: string; access?: string[] };

const req = { body: {} } as express.Request;
const res = {} as express.Response;

function make(opts: MakeOpts = {}) {
  const repos = {
    batch: {
      load: mock.fn(async () => opts.batch),
      setStatus: mock.fn(async () => {}),
      complete: mock.fn(async () => {}),
      create: mock.fn(async (b: Batch) => ({ ...b, id: "b1" }))
    },
    auditLog: { loadForBatch: mock.fn(async () => opts.rows ?? []) }
  };
  const au = { churchId: "ch1", id: opts.userId ?? "u1", checkAccess: (p: string) => (opts.access ?? []).includes(p) };
  const controller = new BatchController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

beforeEach(() => { undoMock.mock.resetCalls(); });

describe("BatchController.undo permission + window", () => {
  it("refuses a non-creator, non-admin caller (401)", async () => {
    const { controller } = make({ batch: { id: "b1", churchId: "ch1", userId: "other", status: "completed", created: new Date() } });
    const result = (await controller.undo("b1", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(undoMock.mock.callCount(), 0);
  });

  it("refuses when the batch is not completed (400)", async () => {
    const { controller } = make({ batch: { id: "b1", churchId: "ch1", userId: "u1", status: "open", created: new Date() } });
    const result = (await controller.undo("b1", req, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(undoMock.mock.callCount(), 0);
  });

  it("refuses when older than the 30-day window (400)", async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const { controller } = make({ batch: { id: "b1", churchId: "ch1", userId: "u1", status: "completed", created: old } });
    const result = (await controller.undo("b1", req, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(undoMock.mock.callCount(), 0);
  });

  it("runs the undo for the creator and stamps status", async () => {
    const { controller, repos } = make({ batch: { id: "b1", churchId: "ch1", userId: "u1", status: "completed", created: new Date() } });
    const result = (await controller.undo("b1", req, res)) as { restored: number };
    assert.ok(undoMock.mock.callCount() > 0);
    assertCalledWith(repos.batch.setStatus, "ch1", "b1", "undone", true);
    assert.equal(result.restored, 2);
  });

  it("runs the undo for a church admin who did not create the batch", async () => {
    const { controller } = make({ batch: { id: "b1", churchId: "ch1", userId: "other", status: "completed", created: new Date() }, userId: "admin", access: ["settingsEdit"] });
    await controller.undo("b1", req, res);
    assert.ok(undoMock.mock.callCount() > 0);
  });
});

describe("BatchController.complete", () => {
  it("stamps itemCount from the batch's audit rows", async () => {
    const { controller, repos } = make({ batch: { id: "b1", churchId: "ch1", userId: "u1", status: "open", created: new Date() }, rows: [1, 2, 3] });
    await controller.complete("b1", req, res);
    assertCalledWith(repos.batch.complete, "ch1", "b1", 3);
  });
});
