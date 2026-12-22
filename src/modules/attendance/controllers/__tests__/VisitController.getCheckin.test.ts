import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Session, ServiceTime, Visit, VisitSession } from "../../models/index.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const gateway = { loadGroupsForCheckin: mock.fn(async (): Promise<{ id: string; name: string; checkinClosed: boolean }[]> => []), loadChurch: mock.fn(async () => ({ id: "c1", timeZone: "America/Chicago" })), loadCampusTimeZones: mock.fn(async () => ({})), loadCampusTimeZone: mock.fn(async (): Promise<string | null> => null) };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });
// jest.requireActual: the real helpers, loaded after the mocks above so they see the same mocked modules.
const { CheckinGateHelper } = await import("../../helpers/CheckinGateHelper.js");
const { CheckinTimeZoneHelper } = await import("../../helpers/CheckinTimeZoneHelper.js");
mock.module("../../helpers/index.js", { exports: { SecurityCodeHelper: { generate: () => "ABCD" }, CheckinGateHelper, CheckinTimeZoneHelper } });

const { VisitController } = await import("../VisitController.js");

// Monday 6:30 PM rehearsal and Wednesday 6:00 PM rehearsal under one service.
const monday: ServiceTime = { id: "stMon", serviceId: "s1", dayOfWeek: 1, startTime: "18:30:00", endTime: "20:00:00", checkinOpenMinutes: 30, checkinCloseMinutes: 15 };
const wednesday: ServiceTime = { id: "stWed", serviceId: "s1", dayOfWeek: 3, startTime: "18:00:00", endTime: "19:30:00", checkinOpenMinutes: 30, checkinCloseMinutes: 15 };

function makeController(visitDate: Date) {
  const repos = {
    visit: {
      convertAllToModel: (_c: string, rows: Visit[]) => rows,
      loadLastLoggedDate: mock.fn(async () => visitDate),
      loadByServiceDatePeopleIds: mock.fn(async (): Promise<Visit[]> => [{ id: "v0", personId: "p1", serviceId: "s1", visitDate, securityCode: "ABCD" }])
    },
    visitSession: {
      convertAllToModel: (_c: string, rows: VisitSession[]) => rows,
      loadByVisitIds: mock.fn(async (): Promise<VisitSession[]> => [
        { id: "vs1", visitId: "v0", sessionId: "sessMon" },
        { id: "vs2", visitId: "v0", sessionId: "sessWed" }
      ])
    },
    session: {
      convertAllToModel: (_c: string, rows: Session[]) => rows,
      loadByIds: mock.fn(async (): Promise<Session[]> => [
        { id: "sessMon", groupId: "g1", serviceTimeId: "stMon" },
        { id: "sessWed", groupId: "g2", serviceTimeId: "stWed" }
      ])
    },
    serviceTime: { loadByIds: mock.fn(async () => [monday, wednesday]) },
    service: { loadAll: mock.fn(async (): Promise<{ id: string; campusId?: string | null }[]> => [{ id: "s1", campusId: null }]) }
  };
  const au = { churchId: "c1", id: "u1", checkAccess: () => true };
  return Object.assign(new VisitController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
}

const asReq = (r: Partial<express.Request>) => r as express.Request;
const req = asReq({ query: { serviceId: "s1", peopleIds: "p1" } });
const res = {} as express.Response;
const serviceTimeIds = (result: Visit[]) => result[0].visitSessions.map((vs) => vs.session.serviceTimeId);

// ChurchAppsSupport#1461: a closed service time from an earlier visit must not ride into today's check-in.
describe("getCheckin template visit", () => {
  // Monday 2026-11-02 6:35 PM Chicago, inside the Monday window; Wednesday's is closed.
  beforeEach(() => mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-11-02T18:35:00-06:00") }));
  afterEach(() => mock.timers.reset());

  it("drops sessions for a closed service time from a visit on an earlier date", async () => {
    const lastWeek = new Date();
    lastWeek.setDate(lastWeek.getDate() - 7);
    lastWeek.setHours(0, 0, 0, 0);
    const result = (await makeController(lastWeek).getCheckin(req, res)) as Visit[];
    assert.deepEqual(serviceTimeIds(result), ["stMon"]);
  });

  it("keeps every session of today's visit", async () => {
    const today = new Date(2026, 10, 2); // the church's date, whatever the server's is
    const result = (await makeController(today).getCheckin(req, res)) as Visit[];
    assert.deepEqual(serviceTimeIds(result), ["stMon", "stWed"]);
  });
});

// ChurchAppsSupport#1755: a group closed for check-in in its settings must not ride into today's check-in.
describe("getCheckin template visit with a closed group", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-11-02T18:35:00-06:00") });
    gateway.loadGroupsForCheckin.mock.mockImplementation(async () => ([
      { id: "g1", name: "Nursery", checkinClosed: false },
      { id: "g2", name: "Toddlers", checkinClosed: true }
    ]));
  });
  afterEach(() => {
    mock.timers.reset();
    gateway.loadGroupsForCheckin.mock.mockImplementation(async () => ([]));
  });

  const groupIds = (result: Visit[]) => result[0].visitSessions.map((vs) => vs.session.groupId);

  it("drops sessions for a closed group from a visit on an earlier date", async () => {
    const lastWeek = new Date();
    lastWeek.setDate(lastWeek.getDate() - 7);
    lastWeek.setHours(0, 0, 0, 0);
    const controller = makeController(lastWeek);
    controller.repos.serviceTime.loadByIds.mock.mockImplementation(async () => ([monday, { ...monday, id: "stWed" }]));
    const result = (await controller.getCheckin(req, res)) as Visit[];
    assert.deepEqual(groupIds(result), ["g1"]);
  });

  it("drops a closed group even when no service time is scheduled", async () => {
    const lastWeek = new Date();
    lastWeek.setDate(lastWeek.getDate() - 7);
    lastWeek.setHours(0, 0, 0, 0);
    const controller = makeController(lastWeek);
    controller.repos.serviceTime.loadByIds.mock.mockImplementation(async () => ([{ id: "stMon" }, { id: "stWed" }]));
    const result = (await controller.getCheckin(req, res)) as Visit[];
    assert.deepEqual(groupIds(result), ["g1"]);
  });

  it("keeps a closed group in today's visit", async () => {
    const today = new Date(2026, 10, 2); // the church's date, whatever the server's is
    const result = (await makeController(today).getCheckin(req, res)) as Visit[];
    assert.deepEqual(groupIds(result), ["g1", "g2"]);
  });
});
