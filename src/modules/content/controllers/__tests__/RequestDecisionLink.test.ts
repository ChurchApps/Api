import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type express from "express";
import type { Event, EventBooking } from "../../models/index.js";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

const createNotifications = mock.fn();
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/IcsWriter.js", { exports: { IcsWriter: { createEvents: mock.fn() } } });
mock.module("../../helpers/index.js", {
  exports: {
    CalendarHelper: { addExceptionDates: mock.fn() },
    HolidayHelper: { getHolidays: mock.fn() },
    Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calendarsAdmin" } }
  }
});
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn(() => "pending") } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper: { parseEvents: mock.fn() } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadGroupMembersForPerson: mock.fn(async (): Promise<unknown[]> => []) }) } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications } } });

const { EventController } = await import("../EventController.js");
const { EventBookingController } = await import("../EventBookingController.js");
const au = { churchId: "c1", personId: "admin", checkAccess: (perm: string) => perm === "contentEdit" };
const req = (body?: unknown) => ({ body } as express.Request);
const res = {} as express.Response;

function wire<T extends InstanceType<typeof EventController> | InstanceType<typeof EventBookingController>>(controller: T, repos: Record<string, unknown>) {
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

beforeEach(() => createNotifications.mock.resetCalls());

// #1495: a request decision should open My Requests in the B1 app.
describe("request decision notifications link to My Requests (#1495)", () => {
  it("event request rejection", async () => {
    const event = { id: "e1", churchId: "c1", title: "Family issues", requestedBy: "p1", approvalStatus: "pending" };
    const controller = wire(new EventController(), { event: { load: mock.fn(async () => event), save: mock.fn(async (e: Event) => e) } });
    await controller.reject("e1", req(), res);
    assertCalledWith(createNotifications, ["p1"], "c1", "event", "e1", 'Your event request "Family issues" was rejected.', "/mobile/myRequests");
  });

  it("room booking approval", async () => {
    const booking = { id: "b1", churchId: "c1", eventId: "e1", roomId: "r1", status: "pending", requestedBy: "p1" };
    const repos = {
      eventBooking: { load: mock.fn(async () => booking), save: mock.fn(async (b: EventBooking) => b) },
      event: { load: mock.fn(async () => ({ id: "e1", title: "Retreat" })), save: mock.fn() },
      room: { load: mock.fn(async () => ({ id: "r1", name: "Fellowship Hall" })) },
      resource: { load: mock.fn() }
    };
    const controller = wire(new EventBookingController(), repos);
    await controller.approve("b1", req({}), res);
    // toHaveBeenCalledWith(..., expect.stringContaining("was approved"), ...)
    assert.ok(callArgs(createNotifications).some(a => a.length === 6 && isDeepStrictEqual([a[0], a[1], a[2], a[3], a[5]], [["p1"], "c1", "eventBooking", "b1", "/mobile/myRequests"]) && typeof a[4] === "string" && a[4].includes("was approved")));
  });
});

// #1546: an optional reason on rejection is appended to the requester's notification.
describe("rejection reason (#1546)", () => {
  const eventRepos = () => {
    const event = { id: "e1", churchId: "c1", title: "Youth Lock-in", requestedBy: "p1", approvalStatus: "pending" };
    return { event: { load: mock.fn(async () => event), save: mock.fn(async (e: Event) => e) } };
  };
  const bookingRepos = () => {
    const booking = { id: "b1", churchId: "c1", eventId: "e1", roomId: "r1", status: "pending", requestedBy: "p1" };
    return {
      eventBooking: { load: mock.fn(async () => booking), save: mock.fn(async (b: EventBooking) => b) },
      event: { load: mock.fn(async () => ({ id: "e1", title: "Youth Lock-in" })), save: mock.fn() },
      room: { load: mock.fn(async () => ({ id: "r1", name: "Room A" })) },
      resource: { load: mock.fn() }
    };
  };

  it("event reject with a reason appends it", async () => {
    const controller = wire(new EventController(), eventRepos());
    await controller.reject("e1", req({ reason: "  Projector is already booked that night.  " }), res);
    assertCalledWith(createNotifications, ["p1"], "c1", "event", "e1", 'Your event request "Youth Lock-in" was rejected: Projector is already booked that night.', "/mobile/myRequests");
  });

  it("event reject without a reason is unchanged", async () => {
    const controller = wire(new EventController(), eventRepos());
    await controller.reject("e1", req({}), res);
    assertCalledWith(createNotifications, ["p1"], "c1", "event", "e1", 'Your event request "Youth Lock-in" was rejected.', "/mobile/myRequests");
  });

  it("booking reject with a reason appends it", async () => {
    const controller = wire(new EventBookingController(), bookingRepos());
    await controller.reject("b1", req({ reason: "Room A is being repainted." }), res);
    assertCalledWith(createNotifications, ["p1"], "c1", "eventBooking", "b1", 'Your request for Room A for "Youth Lock-in" was rejected: Room A is being repainted.', "/mobile/myRequests");
  });

  it("whitespace-only reason leaves the message unchanged", async () => {
    const controller = wire(new EventBookingController(), bookingRepos());
    await controller.reject("b1", req({ reason: "   " }), res);
    assertCalledWith(createNotifications, ["p1"], "c1", "eventBooking", "b1", 'Your request for Room A for "Youth Lock-in" was rejected.', "/mobile/myRequests");
  });

  it("caps the reason at 500 characters", async () => {
    const controller = wire(new EventController(), eventRepos());
    await controller.reject("e1", req({ reason: "x".repeat(600) }), res);
    assert.equal(createNotifications.mock.calls[0].arguments[4], `Your event request "Youth Lock-in" was rejected: ${"x".repeat(500)}`);
  });
});
