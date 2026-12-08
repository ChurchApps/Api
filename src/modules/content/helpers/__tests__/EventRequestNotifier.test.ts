import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

const mockGateway = {
  loadPersonIdsWithPermission: mock.fn(async (_c: string, _contentType: string, _action: string): Promise<string[]> => []),
  loadPeople: mock.fn(async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: id === "p1" ? "Donald Clark" : "Staff" })))
};
const NotificationService = { createNotifications: mock.fn() };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => mockGateway } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.example.test/" } } });

const { EventRequestNotifier } = await import("../EventRequestNotifier.js");

const createNotifications = () => NotificationService.createNotifications;

function holders(map: Record<string, string[]>) {
  mockGateway.loadPersonIdsWithPermission.mock.mockImplementation(async (_c: string, contentType: string, action: string) => map[`${contentType}/${action}`] ?? []);
}

describe("EventRequestNotifier.notifyApprovers (#1734)", () => {
  beforeEach(() => {
    NotificationService.createNotifications = mock.fn();
    mockGateway.loadPersonIdsWithPermission = mock.fn<typeof mockGateway.loadPersonIdsWithPermission>();
  });

  it("notifies Content Edit and Calendars Admin holders once each with the title and approvals link", async () => {
    holders({ "Content/Edit": ["s1", "s2"], "Calendars/Admin": ["s2", "s3"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Youth Retreat" });
    assert.equal(createNotifications().mock.callCount(), 1);
    const [ids, churchId, contentType, contentId, message, link, triggeredBy] = createNotifications().mock.calls[0].arguments as [string[], ...string[]];
    assert.deepEqual([...ids].sort(), ["s1", "s2", "s3"]);
    assert.equal(churchId, "c1");
    assert.equal(contentType, "event");
    assert.equal(contentId, "e1");
    assert.equal(message, 'Donald Clark requested an event: "Youth Retreat"');
    assert.equal(link, "https://admin.example.test/calendars/approvals?request=e1");
    assert.equal(triggeredBy, "p1");
    assert.equal(createNotifications().mock.calls[0].arguments.length, 7);
    assert.ok(!callArgs(mockGateway.loadPersonIdsWithPermission).some(args => isDeepStrictEqual(args, ["c1", "Domain", "Admin"])));
  });

  it("does not notify the requester even when they can approve", async () => {
    holders({ "Content/Edit": ["p1", "s1"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    assert.deepEqual(createNotifications().mock.calls[0].arguments[0], ["s1"]);
  });

  it("falls back to Domain Admins only when nobody else can approve", async () => {
    holders({ "Content/Edit": ["p1"], "Domain/Admin": ["a1", "p1"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    assertCalledWith(mockGateway.loadPersonIdsWithPermission, "c1", "Domain", "Admin");
    assert.deepEqual(createNotifications().mock.calls[0].arguments[0], ["a1"]);
  });

  it("sends nothing when there is no approver", async () => {
    holders({});
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    assert.equal(createNotifications().mock.callCount(), 0);
  });

  it("never throws when a lookup or the notification fails", async () => {
    const spy = mock.method(console, "error", () => undefined);
    holders({ "Content/Edit": ["s1"] });
    createNotifications().mock.mockImplementationOnce(async () => { throw new Error("down"); });
    assert.equal(await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" }), undefined);
    mockGateway.loadPersonIdsWithPermission.mock.mockImplementationOnce(async () => { throw new Error("db"); });
    assert.equal(await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" }), undefined);
    spy.mock.restore();
  });
});
