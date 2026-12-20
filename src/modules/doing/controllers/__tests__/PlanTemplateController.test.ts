import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const canEditMinistry = mock.fn(async () => true);
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditMinistry, canEditPlan: mock.fn(async () => true) } } });
mock.module("../../helpers/PlanTemplateHelper.js", { exports: { PlanTemplateHelper: {} } });

const { PlanTemplateController } = await import("../PlanTemplateController.js");

type JsonOut = { obj: unknown; status: number };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(repos: Record<string, Record<string, ReturnType<typeof mock.fn>>>) {
  const controller = new PlanTemplateController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  return controller;
}

describe("PlanTemplateController.save body shape", () => {
  // Prod 2026-12-20: POST /doing/plantemplates with a single object answered 500 (req.body is not iterable).
  it("answers 400 when the body is not an array", async () => {
    const repos = { planTemplate: { load: mock.fn(), save: mock.fn() } };
    const result = (await makeController(repos).save(req({ body: { name: "Sunday", ministryId: "m1" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.planTemplate.save.mock.callCount(), 0);
  });

  it("saves every template in an array body under the caller's church", async () => {
    const repos = { planTemplate: { load: mock.fn(), save: mock.fn(async (t: unknown) => t) } };
    const result = (await makeController(repos).save(req({ body: [{ name: "Sunday", ministryId: "m1" }] }), res)) as { churchId: string }[];
    assert.equal(repos.planTemplate.save.mock.callCount(), 1);
    assert.equal(result[0].churchId, "c1");
  });
});
