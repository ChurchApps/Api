import "reflect-metadata";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type express from "express";

mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class {} } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: {} } });
mock.module("../../helpers/PushAudienceHelper.js", { exports: { PushAudienceHelper: {} } });
const { NotificationController } = await import("../NotificationController.js");

async function read(churchId?: string, personId?: string) {
  const notification = {
    loadNewCounts: mock.fn(async () => ({ notificationCount: 4, pmCount: 1 })),
    loadForPerson: mock.fn(async () => [{ id: "n" }]),
    markAllRead: mock.fn(async () => undefined)
  };
  const controller = new NotificationController();
  Object.assign(controller, {
    repos: { notification },
    actionWrapper: (_req: unknown, _res: unknown, action: (principal: object) => unknown) => action({ churchId, personId })
  });
  const req = {} as express.Request<{}, {}, []>;
  const res = {} as express.Response;
  return { notification, counts: await controller.loadMyUnread(req, res), list: await controller.loadMy(req, res) };
}

test("an account without a church or person has no tenant inbox", async () => {
  for (const scope of [[undefined, "p"], ["", "p"], ["0", "p"], ["c", undefined]]) {
    const { notification, counts, list } = await read(...scope);
    assert.deepEqual(counts, { notificationCount: 0, pmCount: 0 });
    assert.deepEqual(list, []);
    for (const method of Object.values(notification)) assert.equal(method.mock.callCount(), 0);
  }
});

test("the selected church and person still own all inbox reads and updates", async () => {
  const { notification, counts, list } = await read("c", "p");
  assert.deepEqual(counts, { notificationCount: 4, pmCount: 1 });
  assert.deepEqual(list, [{ id: "n" }]);
  for (const method of Object.values(notification)) assert.deepEqual(method.mock.calls[0].arguments, ["c", "p"]);
});
