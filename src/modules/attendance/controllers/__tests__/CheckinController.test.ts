import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { checkin: "checkin", edit: "attEdit", view: "attView" } } } });
const sendBulkText = mock.fn(async () => ({ ok: true, sent: 1 }));
let loadSetting = mock.fn(async (_churchId: string, _keyName: string): Promise<string | null> => null);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => ({ id: "c1", timeZone: "America/Chicago" }),
      loadCampusTimeZones: async () => ({}),
      loadHouseholdAdults: mock.fn(async () => [{ personId: "a1", mobilePhone: "555", smsOptedOut: false }]),
      loadSetting: (churchId: string, keyName: string) => loadSetting(churchId, keyName)
    }),
    getMessagingModuleGateway: () => ({ sendBulkText })
  }
});
const consume = mock.fn(async (_churchId: string) => true);
mock.module("../../helpers/BroadcastRateLimiter.js", { exports: { BroadcastRateLimiter: { consume: (churchId: string) => consume(churchId) } } });

const { CheckinController } = await import("../CheckinController.js");

type TestAu = { churchId: string; checkAccess: (perm: string) => boolean };
type BroadcastResult = { sent?: number; status?: number };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(perm = "checkin") {
  return Object.assign(new CheckinController(), {
    repos: { visit: { loadActiveByServiceToday: mock.fn(async () => [{ personId: "k1" }]) }, service: { loadAll: async (): Promise<{ id: string }[]> => [] } },
    actionWrapper: (_req: unknown, _res: unknown, action: (au: TestAu) => Promise<unknown>) => action({ churchId: "c1", checkAccess: (p: string) => p === perm }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
}

describe("CheckinController.broadcast", () => {
  beforeEach(() => { sendBulkText.mock.resetCalls(); consume.mock.resetCalls(); });

  it("sends for a kiosk token within limits", async () => {
    const result = (await makeController().broadcast(asReq({ body: { serviceId: "s1", message: "Pickup now" } }), res)) as BroadcastResult;
    assert.equal(result.sent, 1);
    assertCalledWith(consume, "c1");
  });

  it("rejects over-long messages and throttled churches", async () => {
    const long = (await makeController().broadcast(asReq({ body: { serviceId: "s1", message: "x".repeat(481) } }), res)) as BroadcastResult;
    assert.equal(long.status, 400);
    consume.mock.mockImplementationOnce(async () => false);
    const limited = (await makeController().broadcast(asReq({ body: { serviceId: "s1", message: "hi" } }), res)) as BroadcastResult;
    assert.equal(limited.status, 429);
    assert.equal(sendBulkText.mock.callCount(), 0);
  });
});

describe("CheckinController.getSettings", () => {
  // jest's mockReset(): a fresh mock with no implementation.
  beforeEach(() => { loadSetting = mock.fn(async (_churchId: string, _keyName: string): Promise<string | null> => undefined); });

  it("returns the church's check-in announcement with the grade promotion date", async () => {
    loadSetting.mock.mockImplementation(async (_c, key) => (key === "checkinAnnouncement" ? "Kids wing closes at 10:15" : "2026-08-01"));
    const result = await makeController().getSettings(asReq({}), res);
    assert.deepEqual(result, { gradePromotionDate: "2026-08-01", checkinAnnouncement: "Kids wing closes at 10:15" });
    assertCalledWith(loadSetting, "c1", "checkinAnnouncement");
  });

  it("returns a blank announcement when none is set", async () => {
    loadSetting.mock.mockImplementation(async () => null);
    const result = await makeController().getSettings(asReq({}), res);
    assert.deepEqual(result, { gradePromotionDate: null, checkinAnnouncement: "" });
  });

  it("refuses tokens without check-in or attendance view access", async () => {
    const result = (await makeController("none").getSettings(asReq({}), res)) as { status?: number };
    assert.equal(result.status, 401);
    assert.equal(loadSetting.mock.callCount(), 0);
  });
});
