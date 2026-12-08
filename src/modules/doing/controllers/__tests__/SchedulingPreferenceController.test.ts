import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { SchedulingPreference } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });

const { SchedulingPreferenceController } = await import("../SchedulingPreferenceController.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

describe("SchedulingPreferenceController.save", () => {
  it("ignores a client-supplied id from a member so they can't take over another row", async () => {
    const save = mock.fn(async (p: SchedulingPreference) => p);
    const repos = { schedulingPreference: { save } };
    const controller = new SchedulingPreferenceController();
    controller.repos = Object.assign({} as Repos, repos);
    controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: (_perm: IPermission): boolean => false } as AuthenticatedUser);
    await controller.save(req({ body: [{ id: "victimRow", maxPerMonth: 1 }] }), res);
    assertCalledWithMatching(save, { personId: "p1" });
    assert.equal(save.mock.calls[0].arguments[0].id, undefined);
  });
});
