import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

const IcsWriter = { createEvents: mock.fn() };
const CalendarHelper = { addExceptionDates: mock.fn() };
const HolidayHelper = { getHolidays: mock.fn() };
const ApprovalHelper = { determineStatus: mock.fn(() => "pending") };
const ConflictHelper = {
  computeWindow: mock.fn(() => ({ windowStart: new Date("2026-11-01T00:00:00Z"), windowEnd: new Date("2026-11-02T00:00:00Z") })),
  findConflicts: mock.fn((): unknown[] => [])
};
const IcsHelper = { parseEvents: mock.fn() };
const WebhookDispatcher = { emit: mock.fn() };
const mockGateway = { loadChurch: mock.fn() };
const NotificationService = { createNotifications: mock.fn() };
// jest.clearAllMocks(): every mock's recorded calls.
const allMocks = [
  IcsWriter.createEvents,
  CalendarHelper.addExceptionDates,
  HolidayHelper.getHolidays,
  ApprovalHelper.determineStatus,
  ConflictHelper.computeWindow,
  ConflictHelper.findConflicts,
  IcsHelper.parseEvents,
  WebhookDispatcher.emit,
  mockGateway.loadChurch,
  NotificationService.createNotifications
];
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/IcsWriter.js", { exports: { IcsWriter } });
mock.module("../../helpers/index.js", { exports: { CalendarHelper, HolidayHelper, Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calendarsAdmin" } } } });
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => mockGateway } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService } });

const { EventController } = await import("../EventController.js");

// toHaveBeenCalledWith(expect.anything(), expect.objectContaining(expected))
const calledWithAnythingAndMatching = (fn: Parameters<typeof callArgs>[0], expected: object) =>
  assert.ok(callArgs(fn).some((a) => a.length === 2 && a[0] !== null && a[0] !== undefined && objectContains(a[1], expected)), `expected a call matching ${JSON.stringify(expected)}`);

function makeController() {
  const repos = {
    eventBooking: { loadActiveForRooms: mock.fn(async (): Promise<unknown[]> => []), loadActiveForResources: mock.fn(async (): Promise<unknown[]> => []) },
    room: { loadByIds: mock.fn(async (): Promise<unknown[]> => []) },
    resource: { loadByIds: mock.fn(async (): Promise<unknown[]> => []) },
    calendarBlockout: { loadOverlapping: mock.fn(async (): Promise<unknown[]> => []) }
  };
  const au = { churchId: "c1", personId: "p1", checkAccess: () => true };
  const controller = new EventController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return controller;
}

const body = { start: "2026-11-01T15:00:00.000Z", end: "2026-11-01T16:00:00.000Z", roomIds: [] as string[], resources: [] as { resourceId: string; quantity: number }[], timeZone: "America/Chicago" };

describe("EventController.conflicts time zone (#1407)", () => {
  beforeEach(() => allMocks.forEach((fn) => fn.mock.resetCalls()));

  it("words warnings in the browser's zone when the church has none", async () => {
    mockGateway.loadChurch.mock.mockImplementation(async () => ({ id: "c1", timeZone: "" }));
    await makeController().conflicts({ body } as express.Request, {} as express.Response);
    calledWithAnythingAndMatching(ConflictHelper.findConflicts, { timeZone: "America/Chicago" });
  });

  it("keeps the church zone over the browser's zone", async () => {
    mockGateway.loadChurch.mock.mockImplementation(async () => ({ id: "c1", timeZone: "America/New_York" }));
    await makeController().conflicts({ body } as express.Request, {} as express.Response);
    calledWithAnythingAndMatching(ConflictHelper.findConflicts, { timeZone: "America/New_York" });
  });
});
