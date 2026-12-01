const mockGateway = {
  loadPersonIdsWithPermission: jest.fn(async (_c: string, _contentType: string, _action: string): Promise<string[]> => []),
  loadPeople: jest.fn(async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: id === "p1" ? "Donald Clark" : "Staff" })))
};
jest.mock("../../../../shared/modules/index", () => ({ getMembershipModuleGateway: () => mockGateway }));
jest.mock("../../../../shared/helpers/NotificationService", () => ({ NotificationService: { createNotifications: jest.fn() } }));
jest.mock("../../../../shared/helpers/Environment", () => ({ Environment: { b1AdminRoot: "https://admin.example.test/" } }));

import { NotificationService } from "../../../../shared/helpers/NotificationService";
import { EventRequestNotifier } from "../EventRequestNotifier.js";

const createNotifications = NotificationService.createNotifications as jest.Mock;

function holders(map: Record<string, string[]>) {
  mockGateway.loadPersonIdsWithPermission.mockImplementation(async (_c: string, contentType: string, action: string) => map[`${contentType}/${action}`] ?? []);
}

describe("EventRequestNotifier.notifyApprovers (#1734)", () => {
  beforeEach(() => {
    createNotifications.mockReset();
    mockGateway.loadPersonIdsWithPermission.mockReset();
  });

  it("notifies Content Edit and Calendars Admin holders once each with the title and approvals link", async () => {
    holders({ "Content/Edit": ["s1", "s2"], "Calendars/Admin": ["s2", "s3"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Youth Retreat" });
    expect(createNotifications).toHaveBeenCalledTimes(1);
    const [ids, churchId, contentType, contentId, message, link, triggeredBy] = createNotifications.mock.calls[0];
    expect([...ids].sort()).toEqual(["s1", "s2", "s3"]);
    expect(churchId).toBe("c1");
    expect(contentType).toBe("event");
    expect(contentId).toBe("e1");
    expect(message).toBe('Donald Clark requested an event: "Youth Retreat"');
    expect(link).toBe("https://admin.example.test/calendars/approvals?request=e1");
    expect(triggeredBy).toBe("p1");
    expect(createNotifications.mock.calls[0].length).toBe(7);
    expect(mockGateway.loadPersonIdsWithPermission).not.toHaveBeenCalledWith("c1", "Domain", "Admin");
  });

  it("does not notify the requester even when they can approve", async () => {
    holders({ "Content/Edit": ["p1", "s1"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    expect(createNotifications.mock.calls[0][0]).toEqual(["s1"]);
  });

  it("falls back to Domain Admins only when nobody else can approve", async () => {
    holders({ "Content/Edit": ["p1"], "Domain/Admin": ["a1", "p1"] });
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    expect(mockGateway.loadPersonIdsWithPermission).toHaveBeenCalledWith("c1", "Domain", "Admin");
    expect(createNotifications.mock.calls[0][0]).toEqual(["a1"]);
  });

  it("sends nothing when there is no approver", async () => {
    holders({});
    await EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" });
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("never throws when a lookup or the notification fails", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    holders({ "Content/Edit": ["s1"] });
    createNotifications.mockRejectedValueOnce(new Error("down"));
    await expect(EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" })).resolves.toBeUndefined();
    mockGateway.loadPersonIdsWithPermission.mockRejectedValueOnce(new Error("db"));
    await expect(EventRequestNotifier.notifyApprovers("c1", "p1", { id: "e1", title: "Picnic" })).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
