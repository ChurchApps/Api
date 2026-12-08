import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type express from "express";
import type { Event } from "../../models/index.js";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

const CalendarHelper = { addExceptionDates: mock.fn(async (events: Event[]) => { events.forEach((e) => { e.exceptionDates = [new Date("2026-09-06T10:00:00Z")]; }); }) };
const mockGateway = { loadGroupMembersForPerson: mock.fn(async () => [{ groupId: "g1" }, { groupId: "g2" }]), loadActiveGroupIds: mock.fn(async (_c: string, ids: string[]) => ids) };
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    CalendarHelper,
    HolidayHelper: { getHolidays: mock.fn() },
    Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calAdmin" } }
  }
});
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn() } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper: { parseEvents: mock.fn() } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => mockGateway } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret" } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });

const { EventController } = await import("../EventController.js");
const { CalendarFeedTokenHelper } = await import("../../helpers/CalendarFeedTokenHelper.js");

const makeRes = () => {
  const res = { status: mock.fn((): express.Response => res as unknown as express.Response), send: mock.fn((_body?: unknown) => undefined), set: mock.fn() };
  return res;
};
const asRes = (res: ReturnType<typeof makeRes>) => res as unknown as express.Response;
// Jest's not.toHaveBeenCalledWith: no call has exactly these arguments.
const assertNotCalledWith = (fn: Parameters<typeof callArgs>[0], ...args: unknown[]) => assert.ok(!callArgs(fn).some((a) => isDeepStrictEqual(a, args)), `got a call with ${JSON.stringify(args)}`);
const query: express.Request["query"] = { groupId: "g1", churchId: "c1" };
const anon = (_req: express.Request, _res: express.Response, action: () => unknown) => action();
const feedReq = (q: express.Request["query"]) => ({ query: q } as express.Request);

describe("EventController.subscribe ICS", () => {
  it("emits a calendar for events that have exception dates", async () => {
    const controller = new EventController();
    Object.assign(controller, { repos: { event: { loadPublicForGroup: mock.fn(async () => [{ id: "e1", churchId: "c1", title: "Sunday Service", start: new Date("2026-08-23T10:00:00Z"), end: new Date("2026-08-23T11:30:00Z"), recurrenceRule: "FREQ=WEEKLY;BYDAY=SU" }]) } }, actionWrapperAnon: anon });
    const res = makeRes();
    await controller.subscribe({ query } as express.Request, asRes(res));
    assertNotCalledWith(res.status, 500);
    const body = res.send.mock.calls[0].arguments[0];
    assert.ok(body.includes("BEGIN:VEVENT"));
    assert.ok(body.includes("EXDATE"));
  });

  it("omits EXDATE for events without exception dates", async () => {
    CalendarHelper.addExceptionDates.mock.mockImplementationOnce(async (events: Event[]) => { events.forEach((e) => { e.exceptionDates = []; }); });
    const controller = new EventController();
    Object.assign(controller, { repos: { event: { loadPublicForGroup: mock.fn(async () => [{ id: "e2", churchId: "c1", title: "Picnic", start: new Date("2026-08-23T10:00:00Z"), end: new Date("2026-08-23T11:30:00Z") }]) } }, actionWrapperAnon: anon });
    const res = makeRes();
    await controller.subscribe({ query } as express.Request, asRes(res));
    assertNotCalledWith(res.status, 500);
    const body = res.send.mock.calls[0].arguments[0];
    assert.ok(body.includes("BEGIN:VEVENT"));
    assert.ok(!body.includes("EXDATE"));
  });
});

describe("EventController ICS LOCATION", () => {
  const feedFor = async (repos: object, q: express.Request["query"]) => {
    const controller = new EventController();
    Object.assign(controller, { repos, actionWrapperAnon: anon });
    const res = makeRes();
    await controller.subscribe(feedReq(q), asRes(res));
    return res.send.mock.calls[0].arguments[0] as string;
  };
  const picnic = { id: "e4", churchId: "c1", title: "Picnic", start: new Date("2026-08-23T10:00:00Z"), end: new Date("2026-08-23T11:30:00Z") };

  it("writes the event location, escaped", async () => {
    const body = await feedFor({ event: { loadPublicForGroup: mock.fn(async () => [{ ...picnic, location: "City Park, shelter 3; north lot" }]) } }, query);
    assert.ok(body.includes("LOCATION:City Park\\, shelter 3\\; north lot"));
  });

  it("omits LOCATION when the event has none", async () => {
    const body = await feedFor({ event: { loadPublicForGroup: mock.fn(async () => [picnic]) } }, query);
    assert.ok(body.includes("BEGIN:VEVENT"));
    assert.ok(!body.includes("LOCATION"));
  });

  it("hides a private event's location in a room feed", async () => {
    const body = await feedFor({ event: { loadForRoom: mock.fn(async () => [{ ...picnic, visibility: "private", location: "Smith home" }]) } }, { roomId: "r1", churchId: "c1" });
    assert.ok(body.includes("Reserved"));
    assert.ok(!body.includes("Smith home"));
  });
});

describe("EventController personal calendar feed", () => {
  const makeController = () => {
    const controller = new EventController();
    const loadTimeline = mock.fn(async () => [{ id: "e3", churchId: "c1", groupId: "g2", visibility: "private", title: "Elders Meeting", start: new Date("2026-08-24T18:00:00Z"), end: new Date("2026-08-24T19:00:00Z") }]);
    const au = { churchId: "c1", personId: "p1" };
    Object.assign(controller, {
      repos: { event: { loadTimeline } },
      actionWrapperAnon: anon,
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
    });
    const res = makeRes();
    return { controller, loadTimeline, res };
  };

  it("serves the person's group events, private included, for a valid token", async () => {
    const { controller, loadTimeline, res } = makeController();
    const token = CalendarFeedTokenHelper.create("c1", "p1");
    await controller.subscribe(feedReq({ churchId: "c1", personId: "p1", token }), asRes(res));
    assertCalledWith(mockGateway.loadGroupMembersForPerson, "c1", "p1");
    assertCalledWith(loadTimeline, "c1", ["g1", "g2"], []);
    assertCalledWith(res.set, "Content-Type", "text/calendar");
    const body = res.send.mock.calls[0].arguments[0];
    assert.ok(body.includes("BEGIN:VEVENT"));
    assert.ok(body.includes("Elders Meeting"));
  });

  it("rejects a bad token without loading events", async () => {
    const { controller, loadTimeline, res } = makeController();
    await controller.subscribe(feedReq({ churchId: "c1", personId: "p1", token: "bad" }), asRes(res));
    assertCalledWith(res.status, 401);
    assert.equal(loadTimeline.mock.callCount(), 0);
  });

  it("rejects a token signed for another person", async () => {
    const { controller, loadTimeline, res } = makeController();
    const token = CalendarFeedTokenHelper.create("c1", "p2");
    await controller.subscribe(feedReq({ churchId: "c1", personId: "p1", token }), asRes(res));
    assertCalledWith(res.status, 401);
    assert.equal(loadTimeline.mock.callCount(), 0);
  });

  it("hands the signed-in person their own feed token", async () => {
    const { controller, res } = makeController();
    const result = (await controller.subscribeMine({} as express.Request, asRes(res))) as { token: string };
    assert.deepEqual(result, { churchId: "c1", personId: "p1", token: CalendarFeedTokenHelper.create("c1", "p1") });
    assert.equal(CalendarFeedTokenHelper.verify("c1", "p1", result.token), true);
  });
});
