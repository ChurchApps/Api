import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: {} } });

const { MemberPermissionController } = await import("../MemberPermissionController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

function makeController() {
  const save = mock.fn(async (p: unknown) => p);
  const controller = Object.assign(new MemberPermissionController(), {
    repos: { memberPermission: { save, load: mock.fn(), convertAllToModel: (_c: string, rows: unknown[]) => rows } },
    actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", personId: "p1", checkAccess: () => true }),
    formAccess: mock.fn(async () => true),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, save };
}

describe("MemberPermissionController.save", () => {
  // Prod 2026-11-26: POST /membership/memberpermissions with a single object instead of an array threw "req.body is not iterable" (500).
  it("answers 400 when the body is not an array", async () => {
    const { controller, save } = makeController();
    const result = (await controller.save({ body: { contentId: "f1", memberId: "p2" } } as express.Request, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(save.mock.callCount(), 0);
  });

  it("saves each permission in an array with the caller's churchId", async () => {
    const { controller, save } = makeController();
    await controller.save({ body: [{ contentId: "f1", memberId: "p2" }] } as express.Request, res);
    assertCalledWithMatching(save, { churchId: "c1", contentId: "f1" });
  });
});
