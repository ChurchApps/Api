import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { NotificationEntityMute } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// GET /messaging/reminders/mute returns only the caller's own mutes in the caller's church.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: mock.fn() } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, texting: { send: "textingSend" } } } });
mock.module("../../helpers/ReminderEngine.js", { exports: { ReminderEngine: {} } });
mock.module("../../helpers/ReminderAdapter.js", { exports: { ReminderAdapterRegistry: {} } });
mock.module("../../helpers/ReminderBootstrap.js", { exports: { ensureRemindersReady: mock.fn() } });
mock.module("../../helpers/TimezoneHelper.js", { exports: { TimezoneHelper: {} } });

const { ReminderController } = await import("../ReminderController.js");
type ReminderControllerInstance = InstanceType<typeof ReminderController>;

const rows: NotificationEntityMute[] = [
  { id: "m1", churchId: "c1", personId: "p1", entityType: "group", entityId: "g1", level: "muted" },
  { id: "m2", churchId: "c1", personId: "p1", entityType: "conversation", entityId: "cv1", level: "muted" },
  { id: "m3", churchId: "c1", personId: "p2", entityType: "group", entityId: "g2", level: "muted" },
  { id: "m4", churchId: "c2", personId: "p1", entityType: "group", entityId: "g3", level: "muted" }
];

function makeController(principal: { churchId: string; personId?: string }) {
  const notificationEntityMute = { loadForPerson: mock.fn(async (churchId: string, personId: string) => rows.filter((r) => r.churchId === churchId && r.personId === personId)) };
  const controller = new ReminderController();
  Object.assign(controller, {
    repos: { notificationEntityMute },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: unknown) => unknown) => action({ id: "u1", checkAccess: () => false, ...principal }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, notificationEntityMute };
}

const get = (c: ReminderControllerInstance, query: Record<string, unknown> = {}) => c.myMutes({ query } as unknown as express.Request, {} as express.Response) as Promise<NotificationEntityMute[]>;

describe("ReminderController GET /mute", () => {
  it("loads by the caller's church and person from the token", async () => {
    const { controller, notificationEntityMute } = makeController({ churchId: "c1", personId: "p1" });
    const result = await get(controller, { personId: "p2", churchId: "c2" });
    assertCalledWith(notificationEntityMute.loadForPerson, "c1", "p1");
    assert.deepEqual(result.map((m) => m.id), ["m1", "m2"]);
  });

  it("never returns another church's rows for the same person", async () => {
    const { controller } = makeController({ churchId: "c2", personId: "p1" });
    assert.deepEqual((await get(controller)).map((m) => m.id), ["m4"]);
  });

  it("narrows by entityType", async () => {
    const { controller } = makeController({ churchId: "c1", personId: "p1" });
    assert.deepEqual((await get(controller, { entityType: "group" })).map((m) => m.id), ["m1"]);
  });

  it("returns nothing when the caller has no person record", async () => {
    const { controller, notificationEntityMute } = makeController({ churchId: "c1" });
    assert.deepEqual(await get(controller), []);
    assert.equal(notificationEntityMute.loadForPerson.mock.callCount(), 0);
  });
});
