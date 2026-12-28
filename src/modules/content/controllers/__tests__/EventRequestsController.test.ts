import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Event, EventBooking } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

const mockNotifyApprovers = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
const mockLoadPerson = mock.fn(async (_churchId: string, personId: string): Promise<{ id: string } | null> => (personId === "p5" ? { id: "p5" } : null));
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
mock.module("../../helpers/EventRequestNotifier.js", { exports: { EventRequestNotifier: { notifyApprovers: mockNotifyApprovers } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadGroupMembersForPerson: mock.fn(async (): Promise<{ groupId: string }[]> => []), loadPerson: mockLoadPerson }) } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });

const { EventController } = await import("../EventController.js");

type JsonResult = { obj: unknown; status: number };
type BookingRow = EventBooking & { roomName?: string };

interface ControllerOpts {
  event?: Event;
  requests?: Event[];
  resolved?: Event[];
  bookings?: BookingRow[];
  personId?: string;
  access?: string[];
}

function makeController(opts: ControllerOpts = {}) {
  const repos = {
    event: {
      load: mock.fn(async () => opts.event),
      loadRequestsForPerson: mock.fn(async () => opts.requests ?? []),
      loadResolved: mock.fn(async () => opts.resolved ?? []),
      delete: mock.fn(async (): Promise<undefined> => undefined),
      save: mock.fn(async (e: Event) => e)
    },
    eventBooking: {
      loadForEvent: mock.fn(async () => opts.bookings ?? []),
      setRequestedByForEvent: mock.fn(async (_c: string, _e: string, personId: string) => (opts.bookings ?? []).forEach((b) => (b.requestedBy = personId))),
      deleteForEvent: mock.fn(async (): Promise<undefined> => undefined)
    }
  };
  const au = { churchId: "c1", personId: opts.personId ?? "p1", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new EventController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("EventController.getMyRequests (CA-1)", () => {
  it("returns only the caller's requests with their bookings", async () => {
    const { controller, repos } = makeController({ requests: [{ id: "e1", title: "Retreat", requestedBy: "p1" }], bookings: [{ id: "b1", status: "pending" }] });
    const result = await controller.getMyRequests({} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.loadRequestsForPerson, "c1", "p1");
    assertObjectContains((result as Event[])[0], { id: "e1", bookings: [{ id: "b1", status: "pending" }] });
  });
});

describe("EventController.delete self-cancel guard (CA-1)", () => {
  it("lets the requester cancel their own pending request", async () => {
    const { controller, repos } = makeController({ personId: "p1", event: { id: "e1", requestedBy: "p1", approvalStatus: "pending" } });
    await controller.delete("e1", {} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.delete, "c1", "e1");
    assertCalledWith(repos.eventBooking.deleteForEvent, "c1", "e1");
  });

  it("rejects self-cancel once the request is no longer pending", async () => {
    const { controller, repos } = makeController({ personId: "p1", event: { id: "e1", requestedBy: "p1", approvalStatus: "approved" } });
    const result = await controller.delete("e1", {} as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.delete.mock.callCount(), 0);
  });

  it("rejects cancelling someone else's pending request", async () => {
    const { controller, repos } = makeController({ personId: "p2", event: { id: "e1", requestedBy: "p1", approvalStatus: "pending" } });
    const result = await controller.delete("e1", {} as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.delete.mock.callCount(), 0);
  });

  it("still lets staff with content.edit delete any event", async () => {
    const { controller, repos } = makeController({ personId: "p9", access: ["contentEdit"], event: { id: "e1", requestedBy: "p1", approvalStatus: "approved" } });
    await controller.delete("e1", {} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.delete, "c1", "e1");
  });
});

describe("EventController.request hardening (M28)", () => {
  it("rejects anonymous requests", async () => {
    const { controller, repos } = makeController({ personId: "" });
    repos.event.save = mock.fn();
    const result = await controller.request({ body: { title: "x" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.save.mock.callCount(), 0);
  });

  it("drops a groupId the requester is not in and caps field lengths", async () => {
    const { controller, repos } = makeController();
    repos.event.save = mock.fn(async (e: Event) => ({ ...e, id: "e1" }));
    await controller.request({ body: { title: "t".repeat(400), groupId: "foreign" } } as express.Request, {} as express.Response);
    const saved = repos.event.save.mock.calls[0].arguments[0];
    assert.equal(saved.groupId, undefined);
    assert.equal(saved.title.length, 255);
  });

  // #1734: staff who can approve hear about a new request.
  it("notifies the approvers about the saved request and still returns it", async () => {
    mockNotifyApprovers.mock.resetCalls();
    const { controller, repos } = makeController();
    repos.event.save = mock.fn(async (e: Event) => ({ ...e, id: "e1" }));
    const result = await controller.request({ body: { title: "Youth Retreat" } } as express.Request, {} as express.Response);
    assert.ok(callArgs(mockNotifyApprovers).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "p1" && objectContains(a[2], { id: "e1", title: "Youth Retreat", approvalStatus: "pending" })));
    const requested = result as { event: Event; bookings: EventBooking[] };
    assert.deepEqual(Object.keys(requested).sort(), ["bookings", "event"]);
    assertObjectContains(requested.event, { id: "e1" });
    assert.deepEqual(requested.bookings, []);
  });
});

describe("EventController.getResolved (#1488)", () => {
  it("returns decided event requests to calendar admins", async () => {
    const { controller, repos } = makeController({ access: ["calendarsAdmin"], resolved: [{ id: "e2", approvalStatus: "approved" }] });
    const result = await controller.getResolved({} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.loadResolved, "c1");
    assert.deepEqual(result, [{ id: "e2", approvalStatus: "approved" }]);
  });

  it("returns 401 without content edit or calendars admin", async () => {
    const { controller, repos } = makeController({ access: [] });
    const result = await controller.getResolved({} as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.loadResolved.mock.callCount(), 0);
  });
});

describe("EventController.getRequestsForPerson (#1476)", () => {
  it("returns a person's requests with their bookings to calendar admins", async () => {
    const { controller, repos } = makeController({ access: ["calendarsAdmin"], requests: [{ id: "e1", title: "Retreat", requestedBy: "p7" }], bookings: [{ id: "b1", status: "approved", roomName: "Sanctuary" }] });
    const result = await controller.getRequestsForPerson("p7", {} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.loadRequestsForPerson, "c1", "p7");
    assertCalledWith(repos.eventBooking.loadForEvent, "c1", "e1");
    assert.deepEqual(result, [{ id: "e1", title: "Retreat", requestedBy: "p7", bookings: [{ id: "b1", status: "approved", roomName: "Sanctuary" }] }]);
  });

  it("lets content editors see a person's requests", async () => {
    const { controller, repos } = makeController({ access: ["contentEdit"], requests: [] });
    const result = await controller.getRequestsForPerson("p7", {} as express.Request, {} as express.Response);
    assertCalledWith(repos.event.loadRequestsForPerson, "c1", "p7");
    assert.deepEqual(result, []);
  });

  it("returns 401 without content edit or calendars admin, even for someone else's id", async () => {
    const { controller, repos } = makeController({ access: [], personId: "p1" });
    const result = await controller.getRequestsForPerson("p7", {} as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.loadRequestsForPerson.mock.callCount(), 0);
  });
});

describe("EventController.setRequester (#1603)", () => {
  it("returns 401 without content edit or calendars admin", async () => {
    const { controller, repos } = makeController({ event: { id: "e1", requestedBy: "p1", approvalStatus: "pending" } });
    const result = await controller.setRequester("e1", { body: { personId: "p5" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.event.save.mock.callCount(), 0);
  });

  it("returns 404 for an unknown event", async () => {
    const { controller } = makeController({ access: ["calendarsAdmin"] });
    const result = await controller.setRequester("e9", { body: { personId: "p5" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 404);
  });

  it("returns 400 for a person outside the church", async () => {
    const { controller, repos } = makeController({ access: ["calendarsAdmin"], event: { id: "e1", requestedBy: "p1", approvalStatus: "pending" } });
    const result = await controller.setRequester("e1", { body: { personId: "p404" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 400);
    assert.equal(repos.event.save.mock.callCount(), 0);
    assert.equal(repos.eventBooking.setRequestedByForEvent.mock.callCount(), 0);
  });

  it("moves a pending request and every booking on it to the new person", async () => {
    const { controller, repos } = makeController({
      access: ["contentEdit"],
      event: { id: "e1", requestedBy: "p1", approvalStatus: "pending" },
      bookings: [{ id: "b1", eventId: "e1", requestedBy: "p1" }, { id: "b2", eventId: "e1", requestedBy: "p1" }]
    });
    const result = await controller.setRequester("e1", { body: { personId: "p5" } } as express.Request, {} as express.Response);
    assertCalledWithMatching(repos.event.save, { id: "e1", requestedBy: "p5", approvalStatus: "pending" });
    assertCalledWith(repos.eventBooking.setRequestedByForEvent, "c1", "e1", "p5");
    const moved = result as { event: Event; bookings: EventBooking[] };
    assert.equal(moved.event.requestedBy, "p5");
    assert.deepEqual(moved.bookings.map((b) => b.requestedBy), ["p5", "p5"]);
  });

  it("moves the bookings of a staff-created event but leaves the event itself alone", async () => {
    const { controller, repos } = makeController({
      access: ["calendarsAdmin"],
      event: { id: "e1", requestedBy: "p1" },
      bookings: [{ id: "b1", eventId: "e1", requestedBy: "p1" }]
    });
    await controller.setRequester("e1", { body: { personId: "p5" } } as express.Request, {} as express.Response);
    assert.equal(repos.event.save.mock.callCount(), 0);
    assertCalledWith(repos.eventBooking.setRequestedByForEvent, "c1", "e1", "p5");
  });
});
