import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: {} } });

const { PositionController } = await import("../PositionController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const loadByIds = mock.fn(async (..._args: unknown[]) => [{ id: "pos1" }]);
  const loadByPlanIds = mock.fn(async (..._args: unknown[]) => [{ id: "pos1" }]);
  const controller = new PositionController();
  controller.repos = Object.assign({} as Repos, { position: { loadByIds, loadByPlanIds } });
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: () => true } as unknown as AuthenticatedUser);
  return { controller, loadByIds, loadByPlanIds };
}

describe("PositionController id lists", () => {
  // Prod 2026-12-01: GET /doing/positions/ids with no ids called .split on undefined and answered 500.
  it("answers 400 when ids is missing", async () => {
    const { controller, loadByIds } = makeController();
    const result = (await controller.getByIds({ query: {} } as express.Request, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(loadByIds.mock.callCount(), 0);
  });

  it("answers 400 when planIds is missing", async () => {
    const { controller, loadByPlanIds } = makeController();
    const result = (await controller.getByPlanIds({ query: {} } as express.Request, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(loadByPlanIds.mock.callCount(), 0);
  });

  it("loads each listed position", async () => {
    const { controller, loadByIds } = makeController();
    await controller.getByIds({ query: { ids: "pos1,pos2" } } as unknown as express.Request, res);
    assertCalledWith(loadByIds, "c1", ["pos1", "pos2"]);
  });
});
