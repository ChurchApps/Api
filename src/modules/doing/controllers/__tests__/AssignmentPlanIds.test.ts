import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: {}, Permissions: { plans: { edit: "plansEdit" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: {} } });
mock.module("../../helpers/ReminderTokenHelper.js", { exports: { ReminderTokenHelper: {} } });
mock.module("../../helpers/ServingFeedHelper.js", { exports: { ServingFeedHelper: {} } });

import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
const { AssignmentController } = await import("../AssignmentController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const loadByPlanIds = mock.fn(async () => [{ id: "a1", planId: "plan1", personId: "p1" }]);
  const controller = new AssignmentController();
  controller.repos = Object.assign({} as Repos, { assignment: { loadByPlanIds } });
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: () => true } as unknown as AuthenticatedUser);
  return { controller, loadByPlanIds };
}

describe("AssignmentController.getByPlanIds", () => {
  // Prod 2026-11-24: GET /doing/assignments/plan/ids with no planIds called .split on undefined and answered 500.
  it("answers 400 when planIds is missing", async () => {
    const { controller, loadByPlanIds } = makeController();
    const result = (await controller.getByPlanIds({ query: {} } as express.Request, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(loadByPlanIds.mock.callCount(), 0);
  });

  it("loads the assignments for each listed plan", async () => {
    const { controller, loadByPlanIds } = makeController();
    await controller.getByPlanIds({ query: { planIds: "plan1,plan2" } } as unknown as express.Request, res);
    assertCalledWith(loadByPlanIds, "c1", ["plan1", "plan2"]);
  });
});
