import "reflect-metadata";

jest.mock("../DoingBaseController", () => ({ DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../../../shared/helpers/index", () => ({ PlanAuth: {}, Permissions: { plans: { edit: "plansEdit" } } }));
jest.mock("../../../../shared/modules/index", () => ({ getMembershipModuleGateway: () => ({}) }));
jest.mock("../../helpers/PlanHelper", () => ({ PlanHelper: {} }));
jest.mock("../../helpers/ReminderTokenHelper", () => ({ ReminderTokenHelper: {} }));
jest.mock("../../helpers/ServingFeedHelper", () => ({ ServingFeedHelper: {} }));

import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { Repos } from "../../repositories/index.js";
import { AssignmentController } from "../AssignmentController.js";

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const loadByPlanIds = jest.fn(async () => [{ id: "a1", planId: "plan1", personId: "p1" }]);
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
    expect(result.status).toBe(400);
    expect(loadByPlanIds).not.toHaveBeenCalled();
  });

  it("loads the assignments for each listed plan", async () => {
    const { controller, loadByPlanIds } = makeController();
    await controller.getByPlanIds({ query: { planIds: "plan1,plan2" } } as unknown as express.Request, res);
    expect(loadByPlanIds).toHaveBeenCalledWith("c1", ["plan1", "plan2"]);
  });
});
