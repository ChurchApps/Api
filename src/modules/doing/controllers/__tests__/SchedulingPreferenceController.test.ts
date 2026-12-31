import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { interfaces } from "inversify-express-utils";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { SchedulingPreference } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";
const loadActFor = mock.fn(async (): Promise<{ id: string; name: string }[]> => [{ id: "kid", name: "Emma" }]);
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadActFor }) } });
const session = { user: { details: { tokenType: "session" } } } as unknown as interfaces.HttpContext;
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

  it("saves a child's preferences for their parent but nobody else's", async () => {
    const save = mock.fn(async (p: SchedulingPreference) => p);
    const controller = new SchedulingPreferenceController();
    Object.assign(controller, { httpContext: session });
    controller.repos = Object.assign({} as Repos, { schedulingPreference: { save } });
    controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: (_perm: IPermission): boolean => false } as AuthenticatedUser);
    assert.deepEqual(await controller.save(req({ body: [{ personId: "kid" }, { personId: "stranger" }] }), res), { obj: {}, status: 401 });
    assert.equal(save.mock.callCount(), 0);
    await controller.save(req({ body: [{ personId: "kid", maxPerMonth: 2 }] }), res);
    assertCalledWithMatching(save, { personId: "kid", maxPerMonth: 2 });
  });
});
