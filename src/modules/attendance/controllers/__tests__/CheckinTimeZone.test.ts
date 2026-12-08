/** Issues #1300 and #1302: the check-in window is measured in the service's campus zone, then the church zone, then New York. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { ServiceTime } from "../../models/index.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" }, services: { edit: "s" } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });

const gateway = { loadChurch: mock.fn(async (): Promise<{ id: string; timeZone: string | null }> => ({ id: "CHU1", timeZone: null })), loadCampusTimeZone: mock.fn(async () => "America/Los_Angeles"), loadCampusTimeZones: mock.fn(async (): Promise<Record<string, string>> => ({})) };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });

const { ServiceTimeController } = await import("../ServiceTimeController.js");
const { VisitController } = await import("../VisitController.js");

// Sunday 10:00-11:00 AM, check-in opens 30 minutes early.
const serviceTime = () => ({ id: "ST1", serviceId: "S1", name: "10 AM", dayOfWeek: 0, startTime: "10:00", endTime: "11:00", checkinOpenMinutes: 30, checkinCloseMinutes: 0 });

const services = { loadAll: mock.fn(async () => [{ id: "S1", campusId: "CAM1", name: "Sunday" }]) };
const serviceTimeController = () => Object.assign(new ServiceTimeController(), { repos: { service: services } });
const visitController = () => Object.assign(new VisitController(), { repos: { serviceTime: { loadByIds: mock.fn(async () => [serviceTime()]) }, service: services } });

describe("check-in window time zone", () => {
  beforeEach(() => {
    // jest.useFakeTimers() + setSystemTime: Sunday 2026-10-18 10:15 AM Pacific (1:15 PM in New York, after the window closed there).
    mock.timers.enable({ now: new Date("2026-10-18T17:15:00Z") });
  });
  afterEach(() => mock.timers.reset());

  it("lists the service time as open in the campus zone", async () => {
    const times: ServiceTime[] = [serviceTime()];
    await serviceTimeController()["appendCheckinOpen"]("CHU1", times);
    assert.equal(times[0].checkinOpen, true);
  });

  it("does not reject the check-in as notOpen during the local window", async () => {
    const closed = await visitController()["findClosedServiceTimeGroups"]("CHU1", { ST1: new Set(["G1"]) }, { G1: { id: "G1", name: "Nursery", checkinClosed: false } });
    assert.deepEqual(closed, []);
  });

  it("keeps the church zone when it is set", async () => {
    gateway.loadChurch.mock.mockImplementationOnce(async () => ({ id: "CHU1", timeZone: "America/New_York" }));
    const times: ServiceTime[] = [serviceTime()];
    await serviceTimeController()["appendCheckinOpen"]("CHU1", times);
    assert.equal(times[0].checkinOpen, false);
  });

  describe("church zone stored as the New York default (#1302)", () => {
    beforeEach(() => {
      // Sunday 2026-10-18 09:45 AM in Lagos, 4:45 AM in New York (before the window opens there).
      mock.timers.setTime(new Date("2026-10-18T08:45:00Z").getTime());
      gateway.loadChurch.mock.mockImplementation(async () => ({ id: "CHU1", timeZone: "America/New_York" }));
      gateway.loadCampusTimeZones.mock.mockImplementation(async () => ({ CAM1: "Africa/Lagos" }));
    });
    afterEach(() => {
      gateway.loadChurch.mock.mockImplementation(async () => ({ id: "CHU1", timeZone: null }));
      gateway.loadCampusTimeZones.mock.mockImplementation(async () => ({}));
    });

    it("lists the service time as open in its campus zone", async () => {
      const times: ServiceTime[] = [serviceTime()];
      await serviceTimeController()["appendCheckinOpen"]("CHU1", times);
      assert.equal(times[0].checkinOpen, true);
    });

    it("does not reject the check-in as notOpen during the campus window", async () => {
      const closed = await visitController()["findClosedServiceTimeGroups"]("CHU1", { ST1: new Set(["G1"]) }, { G1: { id: "G1", name: "Nursery", checkinClosed: false } });
      assert.deepEqual(closed, []);
    });
  });
});
