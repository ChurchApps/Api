import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const gateway = { loadChurch: mock.fn(async (): Promise<{ timeZone?: string; country?: string } | null> => null), loadCampusTimeZone: mock.fn(async (): Promise<string | null> => null) };
mock.module("../../modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });
const { ChurchDateHelper } = await import("../ChurchDateHelper.js");

// 11:30pm December 31 in Chicago, 12:30am January 1 in New York.
const moment = new Date("2027-01-01T05:30:00Z");
const day = () => ChurchDateHelper.toChurchDate("CHU1", moment);

describe("ChurchDateHelper.toChurchDate", () => {
  beforeEach(() => {
    gateway.loadChurch.mock.mockImplementation(async () => null);
    gateway.loadCampusTimeZone.mock.mockImplementation(async () => null);
  });

  it("uses the church's zone before its campus's", async () => {
    gateway.loadChurch.mock.mockImplementation(async () => ({ timeZone: "America/Chicago" }));
    gateway.loadCampusTimeZone.mock.mockImplementation(async () => "Africa/Nairobi");
    assert.equal(await day(), "2026-12-31");
  });

  it("falls back to a campus zone, then New York", async () => {
    assert.equal(await day(), "2027-01-01");
    gateway.loadCampusTimeZone.mock.mockImplementation(async () => "America/Los_Angeles");
    assert.equal(await day(), "2026-12-31");
  });

  it("does not use the New York default for a church overseas", async () => {
    const sundayMorning = new Date("2027-01-03T04:30:00Z"); // 7:30am in Nairobi, still Saturday in New York
    for (const timeZone of [undefined, "America/New_York"]) {
      gateway.loadChurch.mock.mockImplementation(async () => ({ timeZone, country: "Kenya" }));
      assert.equal(await ChurchDateHelper.toChurchDate("CHU1", sundayMorning), "2027-01-03");
      gateway.loadChurch.mock.mockImplementation(async () => ({ timeZone, country: "US" }));
      assert.equal(await ChurchDateHelper.toChurchDate("CHU1", sundayMorning), "2027-01-02");
    }
  });

  it("still gives a date when the zone is bad or cannot be read", async (t) => {
    t.mock.method(console, "error", () => {});
    gateway.loadChurch.mock.mockImplementation(async () => ({ timeZone: "Mars/Base" }));
    assert.equal(await day(), "2027-01-01");
    gateway.loadChurch.mock.mockImplementation(async () => { throw new Error("down"); });
    assert.equal(await day(), "2027-01-01");
  });
});
