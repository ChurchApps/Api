import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Event, EventBooking } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    CalendarHelper: { addExceptionDates: mock.fn(async (): Promise<void> => undefined) },
    HolidayHelper: { getHolidays: mock.fn() },
    Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calAdmin" } }
  }
});
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn() } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper: { parseEvents: mock.fn() } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });
mock.module("../../helpers/ChurchCurrencyHelper.js", { exports: { ChurchCurrencyHelper: { load: mock.fn(async () => "gbp") } } });

const { EventController } = await import("../EventController.js");

type JsonResult = { obj: unknown; status: number };
type NamedBooking = EventBooking & { roomName?: string; resourceName?: string };
type PublicEvent = Event & { roomNames?: string[]; bookings?: unknown };

const req = {} as express.Request;

const publicEvent = { id: "e1", churchId: "c1", title: "Sunday Service", description: "Worship", photoUrl: "https://cdn/x.jpg", visibility: "public", start: new Date("2026-10-18T10:00:00Z"), end: new Date("2026-10-18T11:30:00Z") };

const build = (event: Event, bookings: NamedBooking[] = []) => {
  const controller = new EventController();
  Object.assign(controller, {
    repos: {
      event: { load: mock.fn(async () => event) },
      eventBooking: { loadForEvent: mock.fn(async () => bookings) }
    },
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action()
  });
  return controller;
};

describe("EventController public event", () => {
  it("returns photoUrl and approved room names", async () => {
    const controller = build(publicEvent, [
      { roomId: "r1", roomName: "Sanctuary", status: "approved" },
      { roomId: "r2", roomName: "Youth Room", status: "rejected" },
      { resourceId: "x1", resourceName: "Projector", status: "approved" }
    ]);
    const result = (await controller.getPublicById("c1", "e1", req, {} as express.Response)) as PublicEvent;
    assert.equal(result.photoUrl, "https://cdn/x.jpg");
    assert.deepEqual(result.roomNames, ["Sanctuary"]);
    assert.equal(result.bookings, undefined);
  });

  it("returns the church's currency with an event people can register for", async () => {
    const get = async (event: Event) => (await build(event).getPublicById("c1", "e1", req, {} as express.Response)) as PublicEvent & { currency?: string };
    assert.equal((await get({ ...publicEvent, registrationEnabled: true })).currency, "gbp");
    assert.equal((await get(publicEvent)).currency, undefined);
  });

  it("hides private, non-registerable events", async () => {
    const controller = build({ ...publicEvent, visibility: "private" });
    assert.equal(await controller.getPublicById("c1", "e1", req, {} as express.Response), null);
  });

  it("serves a single-event ics", async () => {
    const controller = build(publicEvent);
    const res = { status: mock.fn((): express.Response => res as unknown as express.Response), send: mock.fn((_body?: unknown) => undefined), set: mock.fn() };
    await controller.getPublicIcal("c1", "e1", req, res as unknown as express.Response);
    assertCalledWith(res.set, "Content-Type", "text/calendar");
    const body = res.send.mock.calls[0].arguments[0];
    assert.ok(body.includes("BEGIN:VEVENT"));
    assert.ok(body.includes("SUMMARY:Sunday Service"));
  });

  it("returns 404 ics for a hidden event", async () => {
    const controller = build({ ...publicEvent, approvalStatus: "pending" });
    const result = await controller.getPublicIcal("c1", "e1", req, {} as express.Response);
    assert.equal((result as JsonResult).status, 404);
  });
});
