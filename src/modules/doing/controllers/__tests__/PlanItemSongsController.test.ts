import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", {
  exports: {
    PlanAuth: { canEditPlan: mock.fn(async () => true) },
    Permissions: { plans: { edit: { contentType: "Plans", action: "Edit" } }, content: { edit: { contentType: "Content", action: "Edit" } } }
  }
});
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: {} } });
mock.module("@churchapps/apihelper", { exports: {} });

const { PlanItemController } = await import("../PlanItemController.js");

const res = {} as express.Response;
const req = (query: Record<string, string>) => ({ query }) as unknown as express.Request<{}, {}, null>;

function makeController(access: string[], rows: unknown[] = []) {
  const controller = new PlanItemController();
  const loadSongsByDateRange = mock.fn(async (..._args: unknown[]) => rows);
  controller.repos = Object.assign({} as Repos, { planItem: { loadSongsByDateRange } });
  const au = { churchId: "c1", personId: "p1", checkAccess: (p: { contentType: string }) => access.includes(p.contentType) } as unknown as AuthenticatedUser;
  controller.actionWrapper = async (_req, _res, action) => action(au);
  return { controller, loadSongsByDateRange };
}

describe("PlanItemController.getSongsByDateRange", () => {
  it("returns the church's song items in the range for a plans editor", async () => {
    const rows = [{ id: "pi1", planId: "pl1", relatedId: "ak1", serviceDate: new Date("2026-11-01") }];
    const { controller, loadSongsByDateRange } = makeController(["Plans"], rows);
    const result = await controller.getSongsByDateRange(req({ startDate: "2026-10-01", endDate: "2026-11-30" }), res);
    assert.equal(result, rows);
    assertCalledWith(loadSongsByDateRange, "c1", "2026-10-01", "2026-11-30");
  });

  it("allows a song library editor", async () => {
    const { controller, loadSongsByDateRange } = makeController(["Content"]);
    await controller.getSongsByDateRange(req({ startDate: "2026-10-01", endDate: "2026-11-30" }), res);
    assert.ok(loadSongsByDateRange.mock.callCount() > 0);
  });

  it("refuses a user with neither permission", async () => {
    const { controller, loadSongsByDateRange } = makeController([]);
    const result = await controller.getSongsByDateRange(req({ startDate: "2026-10-01", endDate: "2026-11-30" }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(loadSongsByDateRange.mock.callCount(), 0);
  });

  it("rejects missing or malformed dates", async () => {
    const { controller, loadSongsByDateRange } = makeController(["Plans"]);
    assertObjectContains(await controller.getSongsByDateRange(req({ startDate: "2026-10-01" }), res), { status: 400 });
    assertObjectContains(await controller.getSongsByDateRange(req({ startDate: "2026-10-01'; --", endDate: "2026-11-30" }), res), { status: 400 });
    assert.equal(loadSongsByDateRange.mock.callCount(), 0);
  });
});

describe("PlanItemController.save body shape", () => {
  // Prod 2026-12-11: POST /doing/planItems with a single object answered 500 (req.body is not iterable).
  it("answers 400 when the body is not an array", async () => {
    const { controller } = makeController(["Plans"]);
    const save = mock.fn();
    Object.assign(controller.repos, { planItem: { save } });
    const result = (await controller.save({ body: { planId: "pl1", label: "Song" } } as unknown as express.Request, res)) as { status: number };
    assert.equal(result.status, 400);
    assert.equal(save.mock.callCount(), 0);
  });
});
