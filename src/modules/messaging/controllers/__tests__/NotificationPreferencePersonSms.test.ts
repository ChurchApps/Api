import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { NotificationPreference } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// Staff with Texting Send can turn Text reminders on or off for one person (issue #1600).
const createNotificationPrefMock = mock.fn(async (churchId: string, personId: string) => ({ id: "NEW", churchId, personId, allowPush: true, emailFrequency: "daily" }));
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { texting: { send: "textingSend" } } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { createNotificationPref: createNotificationPrefMock } } });
mock.module("../../helpers/NotificationCategoryHelper.js", { exports: { NotificationCategoryHelper: { all: (): unknown[] => [] } } });

const { NotificationPreferenceController } = await import("../NotificationPreferenceController.js");

type JsonResult = { obj?: unknown; status?: number };

const principal = (access: string[]) => ({ id: "u1", churchId: "c1", personId: "staff1", checkAccess: (perm: string) => access.includes(perm) });

function makeController(access: string[], existing?: NotificationPreference) {
  const notificationPreference = {
    loadByPersonId: mock.fn(async () => existing),
    save: mock.fn(async (p: NotificationPreference) => p)
  };
  const controller = new NotificationPreferenceController();
  Object.assign(controller, {
    repos: { notificationPreference },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: ReturnType<typeof principal>) => unknown) => action(principal(access)),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, notificationPreference };
}

const getReq = { params: { personId: "P9" } } as express.Request<{ personId: string }>;
const postReq = (allowSms: boolean) => ({ params: { personId: "P9" }, body: { allowSms } }) as express.Request<{ personId: string }, {}, { allowSms: boolean }>;
const res = {} as express.Response;

beforeEach(() => createNotificationPrefMock.mock.resetCalls());

describe("NotificationPreferenceController person sms", () => {
  it("refuses GET and POST without texting.send", async () => {
    const { controller, notificationPreference } = makeController([]);
    assert.equal(((await controller.loadPersonSms(getReq, res)) as JsonResult).status, 401);
    assert.equal(((await controller.savePersonSms(postReq(true), res)) as JsonResult).status, 401);
    assert.equal(notificationPreference.loadByPersonId.mock.callCount(), 0);
    assert.equal(notificationPreference.save.mock.callCount(), 0);
  });

  it("reads Off without creating a row when the person has none", async () => {
    const { controller, notificationPreference } = makeController(["textingSend"]);
    assert.deepEqual(await controller.loadPersonSms(getReq, res), { allowSms: false });
    assertCalledWith(notificationPreference.loadByPersonId, "c1", "P9");
    assert.equal(createNotificationPrefMock.mock.callCount(), 0);
  });

  it("reads On from an existing row", async () => {
    const { controller } = makeController(["textingSend"], { id: "R1", churchId: "c1", personId: "P9", allowSms: true });
    assert.deepEqual(await controller.loadPersonSms(getReq, res), { allowSms: true });
  });

  it("creates the row when missing and saves only allowSms", async () => {
    const { controller, notificationPreference } = makeController(["textingSend"]);
    assert.deepEqual(await controller.savePersonSms(postReq(true), res), { allowSms: true });
    assertCalledWith(createNotificationPrefMock, "c1", "P9");
    assertCalledWith(notificationPreference.save, { id: "NEW", churchId: "c1", personId: "P9", allowPush: true, emailFrequency: "daily", allowSms: true });
  });

  it("leaves the person's other settings alone on an existing row", async () => {
    const existing = { id: "R1", churchId: "c1", personId: "P9", allowPush: false, emailFrequency: "never", allowSms: true };
    const { controller, notificationPreference } = makeController(["textingSend"], existing);
    assert.deepEqual(await controller.savePersonSms(postReq(false), res), { allowSms: false });
    assert.equal(createNotificationPrefMock.mock.callCount(), 0);
    assertCalledWith(notificationPreference.save, { id: "R1", churchId: "c1", personId: "P9", allowPush: false, emailFrequency: "never", allowSms: false });
  });
});
