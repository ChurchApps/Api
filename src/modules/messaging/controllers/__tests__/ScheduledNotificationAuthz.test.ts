import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { ScheduledNotification } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

// Scheduled push (ChurchAppsSupport#1411): the everyone audience needs content.edit, a group needs groupMembers.edit.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, groupMembers: { edit: "groupMembersEdit" } } } });
const sendNowMock = mock.fn(async () => ({ recipientCount: 1, successCount: 1 }));
mock.module("../../helpers/ScheduledNotificationHelper.js", { exports: { ScheduledNotificationHelper: { sendNow: sendNowMock } } });

const { ScheduledNotificationController } = await import("../ScheduledNotificationController.js");

// What the stubbed json() hands back, and the shape the result assertions read.
interface JsonStub { obj?: unknown; status?: number }
type SaveRequest = Parameters<InstanceType<typeof ScheduledNotificationController>["save"]>[0];

// The mocked Permissions hand checkAccess plain strings.
const principal = (access: string[]) => ({ id: "u1", churchId: "c1", personId: "p1", checkAccess: (perm: unknown) => access.some((a) => a === perm) }) as AuthenticatedUser;
const res = {} as Response;

function makeController(access: string[], existing: ScheduledNotification | null = null) {
  const scheduledNotification = {
    save: mock.fn(async (r: ScheduledNotification) => ({ ...r, id: r.id || "S1" })),
    load: mock.fn(async () => existing),
    loadForChurch: mock.fn(async (): Promise<ScheduledNotification[]> => []),
    cancel: mock.fn(async () => !!existing && existing.status === "pending"),
    delete: mock.fn(async () => !!existing && ["sent", "failed", "cancelled"].includes(existing.status)),
    deleteFinished: mock.fn(async () => 2)
  };
  const controller = new ScheduledNotificationController();
  controller.actionWrapper = (_req, _res, action) => action(principal(access));
  // repos is a partial mock and json() is swapped for a plain stub, so neither matches the real type.
  Object.assign(controller, { repos: { scheduledNotification }, json: (obj: unknown, status: number): JsonStub => ({ obj, status }) });
  return { controller, scheduledNotification };
}

const future = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const body = (over: Omit<ScheduledNotification, "sendAt"> & { sendAt?: string } = {}) => ({ audience: "church", title: "Main session", message: "Starts in 15 minutes", sendAt: future(), ...over });

beforeEach(() => sendNowMock.mock.resetCalls());

describe("ScheduledNotificationController.save", () => {
  it("refuses the everyone audience without content.edit", async () => {
    const { controller, scheduledNotification } = makeController(["groupMembersEdit"]);
    assert.equal((await controller.save({ body: body() } as SaveRequest, res) as JsonStub).status, 401);
    assert.equal(scheduledNotification.save.mock.callCount(), 0);
  });

  it("refuses a group audience without groupMembers.edit", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"]);
    assert.equal((await controller.save({ body: body({ audience: "group", groupId: "g1" }) } as SaveRequest, res) as JsonStub).status, 401);
    assert.equal(scheduledNotification.save.mock.callCount(), 0);
  });

  it("requires a group for the group audience and enforces the dialog's length limits", async () => {
    const { controller } = makeController(["contentEdit", "groupMembersEdit"]);
    assert.equal((await controller.save({ body: body({ audience: "group" }) } as SaveRequest, res) as JsonStub).status, 400);
    assert.equal((await controller.save({ body: body({ title: "x".repeat(81) }) } as SaveRequest, res) as JsonStub).status, 400);
    assert.equal((await controller.save({ body: body({ link: "javascript:alert(1)" }) } as SaveRequest, res) as JsonStub).status, 400);
  });

  it("saves a future send as pending for the caller's church", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"]);
    await controller.save({ body: body({ churchId: "other" }) } as SaveRequest, res);
    assertCalledWithMatching(scheduledNotification.save, { churchId: "c1", status: "pending", audience: "church", createdByPersonId: "p1" });
    assert.equal(sendNowMock.mock.callCount(), 0);
  });

  it("sends right away when the send time has already passed", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"]);
    const result = await controller.save({ body: body({ sendAt: new Date(Date.now() - 60000).toISOString() }) } as SaveRequest, res);
    assert.ok(callArgs(sendNowMock).some((args) => args.length === 2 && args[0] !== null && args[0] !== undefined && objectContains(args[1], { id: "S1", churchId: "c1" })));
    assert.equal(scheduledNotification.save.mock.callCount(), 1);
    assertObjectContains(result, { status: "sent", recipientCount: 1 });
  });

  it("refuses to edit a notification that already went out", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"], { id: "S1", churchId: "c1", audience: "church", status: "sent" });
    assert.equal((await controller.save({ body: body({ id: "S1" }) } as SaveRequest, res) as JsonStub).status, 409);
    assert.equal(scheduledNotification.save.mock.callCount(), 0);
  });
});

describe("ScheduledNotificationController.cancel", () => {
  // ChurchAppsSupport#1456: a finished notification is removed from the Recent list instead of refused.
  it("removes a notification that already went out", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"], { id: "S1", churchId: "c1", audience: "church", status: "sent" });
    const result = await controller.cancel("S1", {} as Request, res);
    assertCalledWith(scheduledNotification.delete, "c1", "S1");
    assert.equal(scheduledNotification.cancel.mock.callCount(), 0);
    assertObjectContains(result, { id: "S1", deleted: true });
  });

  it("leaves a notification alone while it is being sent", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"], { id: "S1", churchId: "c1", audience: "church", status: "processing" });
    assert.equal((await controller.cancel("S1", {} as Request, res) as JsonStub).status, 409);
    assert.equal(scheduledNotification.delete.mock.callCount(), 0);
    assert.equal(scheduledNotification.cancel.mock.callCount(), 0);
  });

  it("refuses a group admin removing a sent everyone notification", async () => {
    const { controller, scheduledNotification } = makeController(["groupMembersEdit"], { id: "S1", churchId: "c1", audience: "church", status: "sent" });
    assert.equal((await controller.cancel("S1", {} as Request, res) as JsonStub).status, 401);
    assert.equal(scheduledNotification.delete.mock.callCount(), 0);
  });

  it("cancels a pending send", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit"], { id: "S1", churchId: "c1", audience: "church", status: "pending" });
    await controller.cancel("S1", {} as Request, res);
    assertCalledWith(scheduledNotification.cancel, "c1", "S1");
  });

  it("refuses a group admin cancelling an everyone send", async () => {
    const { controller, scheduledNotification } = makeController(["groupMembersEdit"], { id: "S1", churchId: "c1", audience: "church", status: "pending" });
    assert.equal((await controller.cancel("S1", {} as Request, res) as JsonStub).status, 401);
    assert.equal(scheduledNotification.cancel.mock.callCount(), 0);
  });
});

describe("ScheduledNotificationController.clearRecent", () => {
  it("clears only the audiences the caller can send to", async () => {
    const { controller, scheduledNotification } = makeController(["groupMembersEdit"]);
    assert.deepEqual(await controller.clearRecent({} as Request, res), { deleted: 2 });
    assertCalledWith(scheduledNotification.deleteFinished, "c1", ["group"]);
  });

  it("clears both audiences for a caller with both permissions", async () => {
    const { controller, scheduledNotification } = makeController(["contentEdit", "groupMembersEdit"]);
    await controller.clearRecent({} as Request, res);
    assertCalledWith(scheduledNotification.deleteFinished, "c1", ["church", "group"]);
  });

  it("refuses a caller with neither permission", async () => {
    const { controller, scheduledNotification } = makeController([]);
    assert.equal((await controller.clearRecent({} as Request, res) as JsonStub).status, 401);
    assert.equal(scheduledNotification.deleteFinished.mock.callCount(), 0);
  });
});
