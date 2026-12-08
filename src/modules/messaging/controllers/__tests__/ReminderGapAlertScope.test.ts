import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { ReminderDefinition } from "../../models/index.js";
import { assertCalledWithMatching, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

// A plan type keeps its volunteer reminder and its leader gap alert as two separate definitions.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: mock.fn() } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, texting: { send: "textingSend" } } } });
mock.module("../../helpers/ReminderEngine.js", { exports: { ReminderEngine: { reExpandForScope: mock.fn(async (): Promise<void> => undefined) } } });
mock.module("../../helpers/ReminderAdapter.js", { exports: { ReminderAdapterRegistry: { get: () => ({ category: "serving_schedule" }), has: () => true } } });
mock.module("../../helpers/ReminderBootstrap.js", { exports: { ensureRemindersReady: mock.fn() } });
mock.module("../../helpers/TimezoneHelper.js", { exports: { TimezoneHelper: {} } });

const { ReminderController } = await import("../ReminderController.js");
type ReminderControllerInstance = InstanceType<typeof ReminderController>;

type SaveReq = Parameters<ReminderControllerInstance["saveForScope"]>[2];

function makeController(existing: ReminderDefinition[]) {
  const reminderDefinition = {
    loadForScope: mock.fn(async () => existing),
    save: mock.fn(async (d: ReminderDefinition) => ({ ...d, id: d.id || "new" }))
  };
  const controller = new ReminderController();
  Object.assign(controller, {
    repos: { reminderDefinition },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: unknown) => unknown) =>
      action({ churchId: "c1", personId: "p1", checkAccess: (perm: string) => perm === "contentEdit" }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, reminderDefinition };
}

const save = (c: ReminderControllerInstance, recipientMode: string) =>
  c.saveForScope("plan", "pt1", { body: { offsets: [4320], channels: ["push", "email"], recipientMode } } as SaveReq, {} as express.Response);

describe("ReminderController scope save: volunteer reminder vs leader gap alert", () => {
  const volunteer: ReminderDefinition = { id: "vol", recipientMode: "assignments", channels: "push,email" };
  const gap: ReminderDefinition = { id: "gap", recipientMode: "leaderGaps", channels: "push,email" };

  it("turning on the gap alert creates its own definition instead of overwriting the volunteer reminder", async () => {
    const { controller, reminderDefinition } = makeController([volunteer]);
    await save(controller, "leaderGaps");
    // objectContaining({ id: undefined }) requires the key to be present.
    assert.ok(callArgs(reminderDefinition.save).some((args) => args.length === 1 && objectContains(args[0], { id: undefined, recipientMode: "leaderGaps", scopeId: "pt1" }) && "id" in (args[0] as object)));
  });

  it("saving the volunteer reminder updates it and leaves the gap alert alone", async () => {
    const { controller, reminderDefinition } = makeController([gap, volunteer]);
    await save(controller, "assignments");
    assertCalledWithMatching(reminderDefinition.save, { id: "vol", recipientMode: "assignments" });
  });

  it("saving the gap alert again updates the same definition", async () => {
    const { controller, reminderDefinition } = makeController([volunteer, gap]);
    await save(controller, "leaderGaps");
    assertCalledWithMatching(reminderDefinition.save, { id: "gap" });
  });
});
