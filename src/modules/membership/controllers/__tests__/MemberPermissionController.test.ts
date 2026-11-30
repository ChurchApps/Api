import "reflect-metadata";

jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: {} }));

import express from "express";
import { MemberPermissionController } from "../MemberPermissionController.js";

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const save = jest.fn(async (p: unknown) => p);
  const controller = Object.assign(new MemberPermissionController(), {
    repos: { memberPermission: { save, load: jest.fn(), convertAllToModel: (_c: string, rows: unknown[]) => rows } },
    actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", personId: "p1", checkAccess: () => true }),
    formAccess: jest.fn(async () => true),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, save };
}

describe("MemberPermissionController.save", () => {
  // Prod 2026-11-26: POST /membership/memberpermissions with a single object instead of an array threw "req.body is not iterable" (500).
  it("answers 400 when the body is not an array", async () => {
    const { controller, save } = makeController();
    const result = (await controller.save({ body: { contentId: "f1", memberId: "p2" } } as express.Request, res)) as JsonResult;
    expect(result.status).toBe(400);
    expect(save).not.toHaveBeenCalled();
  });

  it("saves each permission in an array with the caller's churchId", async () => {
    const { controller, save } = makeController();
    await controller.save({ body: [{ contentId: "f1", memberId: "p2" }] } as express.Request, res);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ churchId: "c1", contentId: "f1" }));
  });
});
