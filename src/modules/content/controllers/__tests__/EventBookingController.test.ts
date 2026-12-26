import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calendarsAdmin" } } } });
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn(() => "pending") } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadGroupMembersForPerson: mock.fn(async () => [{ groupId: "approvers" }]) }) } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });

import type { CuratedEvent, Event, EventBooking } from "../../models/index.js";

const { EventBookingController } = await import("../EventBookingController.js");

type JsonResult = { obj: unknown; status: number };
type ResolvedBooking = EventBooking & { roomApprovalGroupId?: string; resourceApprovalGroupId?: string };

interface ControllerOpts {
  event?: Partial<Event>;
  curatedEvents?: CuratedEvent[];
  resolved?: ResolvedBooking[];
  access?: string[];
}

function makeController(opts: ControllerOpts = {}) {
  const event: Event = { id: "e1", churchId: "c1", groupId: "g1", title: "Women's Bible Study", visibility: "private", ...opts.event };
  const bookings: Record<string, EventBooking> = { b1: { id: "b1", churchId: "c1", eventId: "e1", roomId: "r1", status: "pending" }, b2: { id: "b2", churchId: "c1", eventId: "e1", roomId: "r2", status: "pending" } };
  const curatedEvents: CuratedEvent[] = [...(opts.curatedEvents ?? [])];
  const repos = {
    eventBooking: {
      load: mock.fn(async (_c: string, id: string) => bookings[id]),
      save: mock.fn(async (b: EventBooking) => b),
      loadResolved: mock.fn(async () => (opts.resolved ?? []).map((r) => ({ ...r })))
    },
    event: {
      load: mock.fn(async () => event),
      save: mock.fn(async (e: Event) => e)
    },
    room: { load: mock.fn(async () => ({ id: "r1", name: "Fellowship Hall", approvalGroupId: "approvers" })) },
    resource: { load: mock.fn(async (): Promise<undefined> => undefined) },
    curatedCalendar: { load: mock.fn(async (_c: string, id: string) => (id === "cal1" ? { id: "cal1", churchId: "c1", name: "Church Calendar" } : undefined)) },
    curatedEvent: {
      loadByCuratedCalendarId: mock.fn(async (_c: string, calId: string) => curatedEvents.filter((ce) => ce.curatedCalendarId === calId)),
      save: mock.fn(async (ce: CuratedEvent) => { curatedEvents.push(ce); return ce; })
    }
  };
  const au = { churchId: "c1", personId: "p1", checkAccess: (perm: string) => (opts.access ?? ["contentEdit"]).includes(perm) };
  const controller = new EventBookingController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, event, curatedEvents };
}

describe("EventBookingController.approve publish (#1116)", () => {
  it("approves without a body exactly as before", async () => {
    const { controller, repos } = makeController();
    const result = await controller.approve("b1", { body: {} } as express.Request, {} as express.Response);
    assert.equal((result as EventBooking).status, "approved");
    assert.equal(repos.event.save.mock.callCount(), 0);
    assert.equal(repos.curatedEvent.save.mock.callCount(), 0);
  });

  it("makes the booking's event public when publish is set", async () => {
    const { controller, repos, event } = makeController();
    await controller.approve("b1", { body: { publish: true } } as express.Request, {} as express.Response);
    assertCalledWithMatching(repos.event.save, { id: "e1", visibility: "public" });
    assert.equal(event.visibility, "public");
    assert.equal(repos.curatedEvent.save.mock.callCount(), 0);
  });

  it("adds the event to the chosen curated calendar only once across bookings", async () => {
    const { controller, repos, curatedEvents } = makeController();
    await controller.approve("b1", { body: { publish: true, curatedCalendarId: "cal1" } } as express.Request, {} as express.Response);
    await controller.approve("b2", { body: { publish: true, curatedCalendarId: "cal1" } } as express.Request, {} as express.Response);
    assert.equal(repos.curatedEvent.save.mock.callCount(), 1);
    assert.deepEqual(curatedEvents, [{ churchId: "c1", curatedCalendarId: "cal1", groupId: "g1", eventId: "e1" }]);
  });

  it("skips the curated row when the event's whole group is already on the calendar", async () => {
    const { controller, repos } = makeController({ curatedEvents: [{ id: "ce1", churchId: "c1", curatedCalendarId: "cal1", groupId: "g1", eventId: null }] });
    await controller.approve("b1", { body: { publish: true, curatedCalendarId: "cal1" } } as express.Request, {} as express.Response);
    assert.equal(repos.curatedEvent.save.mock.callCount(), 0);
  });

  it("returns 400 for a curated calendar outside the church", async () => {
    const { controller, repos } = makeController();
    const result = await controller.approve("b1", { body: { publish: true, curatedCalendarId: "other" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 400);
    assert.equal(repos.eventBooking.save.mock.callCount(), 0);
  });

  it("returns 401 for a curated calendar without content.edit", async () => {
    const { controller, repos } = makeController({ access: ["calendarsAdmin"] });
    const result = await controller.approve("b1", { body: { publish: true, curatedCalendarId: "cal1" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.eventBooking.save.mock.callCount(), 0);
  });

  it("returns 401 when an approval-group member tries to publish", async () => {
    const { controller, repos } = makeController({ access: [] });
    const result = await controller.approve("b1", { body: { publish: true } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.eventBooking.save.mock.callCount(), 0);
  });

  it("still lets an approval-group member approve without publishing", async () => {
    const { controller, repos } = makeController({ access: [] });
    const result = await controller.approve("b1", { body: {} } as express.Request, {} as express.Response);
    assert.equal((result as EventBooking).status, "approved");
    assert.equal(repos.event.save.mock.callCount(), 0);
  });

  it("ignores publish on reject", async () => {
    const { controller, repos } = makeController();
    const result = await controller.reject("b1", { body: { publish: true, curatedCalendarId: "cal1" } } as express.Request, {} as express.Response);
    assert.equal((result as EventBooking).status, "rejected");
    assert.equal(repos.event.save.mock.callCount(), 0);
    assert.equal(repos.curatedEvent.save.mock.callCount(), 0);
  });
});

describe("EventBookingController.getResolved (#1488)", () => {
  const resolved = [
    { id: "b3", roomId: "r1", roomApprovalGroupId: "approvers", status: "approved", requestedBy: "p2", resolvedBy: "p1" },
    { id: "b4", resourceId: "x1", resourceApprovalGroupId: "facilities", status: "rejected", requestedBy: "p3", resolvedBy: "p9" }
  ];

  it("returns every decided booking to a resolver without computing conflicts", async () => {
    const { controller, repos } = makeController({ resolved });
    const result = await controller.getResolved({} as express.Request, {} as express.Response);
    assertCalledWith(repos.eventBooking.loadResolved, "c1");
    assert.deepEqual((result as EventBooking[]).map((r) => r.id), ["b3", "b4"]);
    assert.ok(!("conflicts" in (result as EventBooking[])[0]));
  });

  it("limits an approval-group member to their own groups' bookings", async () => {
    const { controller } = makeController({ resolved, access: [] });
    const result = await controller.getResolved({} as express.Request, {} as express.Response);
    assert.deepEqual((result as EventBooking[]).map((r) => r.id), ["b3"]);
  });
});

describe("EventBookingController.save", () => {
  const save = async (booking: EventBooking) => {
    const t = makeController({ access: [] });
    Object.assign(t.controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (a: unknown) => unknown) => action({ churchId: "c1", personId: "p1", leaderGroupIds: ["g1"], checkAccess: () => false }) });
    t.repos.eventBooking.load.mock.mockImplementation(async () => ({ id: "b1", churchId: "c1", eventId: "e1", roomId: "r1", quantity: 1, status: "approved", startTime: new Date("2027-01-01T10:00:00Z") }));
    return (await t.controller.save({ body: [booking] } as express.Request<{}, {}, EventBooking[]>, {} as express.Response)) as EventBooking[] & JsonResult;
  };

  it("refuses a booking for a room and a resource at once", async () => {
    assert.equal((await save({ eventId: "e1", roomId: "r1", resourceId: "x1" })).status, 400);
  });

  it("asks for approval again when a leader moves an approved booking", async () => {
    assert.equal((await save({ id: "b1", eventId: "e1", roomId: "r1", startTime: new Date("2027-01-01T18:00:00Z") }))[0].status, "pending");
    assert.equal((await save({ id: "b1", eventId: "e1", roomId: "r1", startTime: "2027-01-01T10:00:00.000Z" as unknown as Date }))[0].status, "approved");
  });
});
