import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { ReminderDefinition } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// Texting volunteers and groups needs texting.send; reminder definitions must not be a way around it.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: mock.fn() } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, texting: { send: "textingSend" } } } });
mock.module("../../helpers/ReminderEngine.js", { exports: { ReminderEngine: { reExpandForEntity: mock.fn(async (): Promise<void> => undefined), reExpandForScope: mock.fn(async (): Promise<void> => undefined) } } });
mock.module("../../helpers/ReminderAdapter.js", { exports: { ReminderAdapterRegistry: { get: () => ({ category: "eventReminder" }), has: () => true } } });
mock.module("../../helpers/ReminderBootstrap.js", { exports: { ensureRemindersReady: mock.fn() } });
mock.module("../../helpers/TimezoneHelper.js", { exports: { TimezoneHelper: {} } });

const { ReminderController } = await import("../ReminderController.js");
type ReminderControllerInstance = InstanceType<typeof ReminderController>;

type SaveReq = Parameters<ReminderControllerInstance["saveForEntity"]>[2];

const principal = (access: string[]) => ({ id: "u1", churchId: "c1", personId: "p1", checkAccess: (perm: string) => access.includes(perm) });

function makeController(access: string[], existing: ReminderDefinition[] = []) {
  const reminderDefinition = {
    loadForEntity: mock.fn(async () => existing),
    loadForScope: mock.fn(async () => existing),
    save: mock.fn(async (d: ReminderDefinition) => ({ ...d, id: d.id || "def1" }))
  };
  const controller = new ReminderController();
  Object.assign(controller, {
    repos: { reminderDefinition },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: ReturnType<typeof principal>) => unknown) => action(principal(access)),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, reminderDefinition };
}

const call = async (c: ReminderControllerInstance, route: "entity" | "scope", channels: string | string[]) => (await (route === "entity"
  ? c.saveForEntity("event", "e1", { body: { offsets: [60], channels } } as SaveReq, {} as express.Response)
  : c.saveForScope("plan", "pt1", { body: { offsets: [60], channels } } as SaveReq, {} as express.Response))) as { status?: number };

for (const route of ["entity", "scope"] as const) {
  describe(`ReminderController ${route} save with the sms channel`, () => {
    it("refuses content.edit without texting.send", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit"]);
      assert.equal((await call(controller, route, ["push", "sms"])).status, 401);
      assert.equal(reminderDefinition.save.mock.callCount(), 0);
    });

    it("refuses a comma-separated sms channel too", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit"]);
      assert.equal((await call(controller, route, "email, sms")).status, 401);
      assert.equal(reminderDefinition.save.mock.callCount(), 0);
    });

    it("refuses an sms channel tucked inside a list entry", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit"]);
      assert.equal((await call(controller, route, ["push,sms"])).status, 401);
      assert.equal(reminderDefinition.save.mock.callCount(), 0);
    });

    it("saves when the caller can send texts", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit", "textingSend"]);
      await call(controller, route, ["sms"]);
      assertCalledWithMatching(reminderDefinition.save, { channels: "sms" });
    });

    it("lets content.edit re-save a definition that already texts", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit"], [{ id: "def1", channels: "push,sms" }]);
      await call(controller, route, ["push", "sms"]);
      assert.ok(reminderDefinition.save.mock.callCount() > 0);
    });

    it("leaves push and email alone", async () => {
      const { controller, reminderDefinition } = makeController(["contentEdit"]);
      await call(controller, route, ["push", "email"]);
      assert.ok(reminderDefinition.save.mock.callCount() > 0);
    });
  });
}
