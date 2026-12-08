import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Repos } from "../../repositories/index.js";
import type { DeliveryLog } from "../../models/index.js";

mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, messaging: { admin: "messagingAdmin" } } } });

const { DeliveryLogController } = await import("../DeliveryLogController.js");

type EmailStatus = { bounced: boolean; address?: string; date?: Date };
const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

const attemptTime = new Date("2026-11-20T10:00:00Z");

// Permissions are mocked as plain strings, so granted holds those strings.
function makeController(granted: unknown[], latest: Partial<DeliveryLog> | null) {
  const controller = new DeliveryLogController();
  const loadLatestEmailEvent = mock.fn(async () => latest);
  controller.repos = Object.assign({} as Repos, { deliveryLog: { loadLatestEmailEvent } });
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "viewer", checkAccess: (p: IPermission) => granted.includes(p) } as AuthenticatedUser);
  return { controller, loadLatestEmailEvent };
}

const bounce = { deliveryMethod: "sesBounce", deliveryAddress: "a@x.com", attemptTime, errorMessage: "General", contentType: "email" };

describe("DeliveryLogController.loadEmailStatus", () => {
  it("reports a bounce to a People viewer with only the address and date", async () => {
    const { controller, loadLatestEmailEvent } = makeController(["peopleView"], bounce);
    const result = await controller.loadEmailStatus("p1", req, res);
    assertCalledWith(loadLatestEmailEvent, "c1", "p1");
    assert.deepEqual(result, { bounced: true, address: "a@x.com", date: attemptTime });
  });

  it("answers a People editor", async () => {
    const { controller } = makeController(["peopleEdit"], bounce);
    assert.equal(((await controller.loadEmailStatus("p1", req, res)) as EmailStatus).bounced, true);
  });

  it("is not bounced when a send came after the bounce", async () => {
    const { controller } = makeController(["peopleView"], { deliveryMethod: "email", deliveryAddress: "a@x.com", attemptTime, success: true });
    assert.deepEqual(await controller.loadEmailStatus("p1", req, res), { bounced: false });
  });

  it("is not bounced when nothing was sent", async () => {
    const { controller } = makeController(["peopleView"], null);
    assert.deepEqual(await controller.loadEmailStatus("p1", req, res), { bounced: false });
  });

  it("lets a person check their own address", async () => {
    const { controller } = makeController([], bounce);
    assert.equal(((await controller.loadEmailStatus("viewer", req, res)) as EmailStatus).bounced, true);
  });

  it("refuses someone without People access", async () => {
    const { controller, loadLatestEmailEvent } = makeController([], bounce);
    assert.deepEqual(await controller.loadEmailStatus("p1", req, res), { obj: {}, status: 401 });
    assert.equal(loadLatestEmailEvent.mock.callCount(), 0);
  });
});
