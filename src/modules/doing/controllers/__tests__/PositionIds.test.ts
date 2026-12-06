import "reflect-metadata";

jest.mock("../DoingBaseController", () => ({ DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../../../shared/helpers/index", () => ({ PlanAuth: {} }));

import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { Repos } from "../../repositories/index.js";
import { PositionController } from "../PositionController.js";

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const loadByIds = jest.fn(async () => [{ id: "pos1" }]);
  const loadByPlanIds = jest.fn(async () => [{ id: "pos1" }]);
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
    expect(result.status).toBe(400);
    expect(loadByIds).not.toHaveBeenCalled();
  });

  it("answers 400 when planIds is missing", async () => {
    const { controller, loadByPlanIds } = makeController();
    const result = (await controller.getByPlanIds({ query: {} } as express.Request, res)) as JsonResult;
    expect(result.status).toBe(400);
    expect(loadByPlanIds).not.toHaveBeenCalled();
  });

  it("loads each listed position", async () => {
    const { controller, loadByIds } = makeController();
    await controller.getByIds({ query: { ids: "pos1,pos2" } } as unknown as express.Request, res);
    expect(loadByIds).toHaveBeenCalledWith("c1", ["pos1", "pos2"]);
  });
});
