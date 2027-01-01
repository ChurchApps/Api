import "reflect-metadata";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it, mock } from "node:test";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

const db = sqliteFixture("giving");
mock.module("../../db/index.js", { exports: { getDb: () => db } });
let timeZone = "America/Chicago";
const loadChurch = mock.fn(async () => ({ timeZone }));
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch, loadCampusTimeZone: async () => null }) } });
const { CampaignRepo } = await import("../CampaignRepo.js");

const names = async (now: string, churchId = "c1") => {
  mock.timers.enable({ apis: ["Date"], now: new Date(now) });
  return (await new CampaignRepo().loadPublic(churchId)).map((c) => c.name);
};

describe("CampaignRepo.loadPublic on a campaign's last day", () => {
  before(async () => {
    await db.insertInto("campaigns" as never).values([
      { id: "year", churchId: "c1", name: "Year End", startDate: "2026-01-01", endDate: "2026-12-31", showPublic: 1, allowSelfPledge: 1, removed: 0 },
      { id: "open", churchId: "c1", name: "No End", startDate: "2026-02-01", endDate: null, showPublic: 1, allowSelfPledge: 1, removed: 0 },
      { id: "open2", churchId: "c2", name: "No End", startDate: "2026-02-01", endDate: null, showPublic: 1, allowSelfPledge: 1, removed: 0 }
    ] as never).execute();
  });

  afterEach(() => {
    mock.timers.reset();
    timeZone = "America/Chicago";
    loadChurch.mock.resetCalls();
  });
  after(() => db.destroy());

  it("keeps it until midnight at the church, not midnight UTC", async () => {
    assert.deepEqual(await names("2027-01-01T05:30:00Z"), ["Year End", "No End"]); // 11:30pm in Chicago
  });

  it("drops it once the church's day is over", async () => {
    assert.deepEqual(await names("2027-01-01T06:30:00Z"), ["No End"]);
  });

  it("drops it at midnight for a church ahead of UTC", async () => {
    timeZone = "Pacific/Auckland";
    assert.deepEqual(await names("2026-12-31T12:00:00Z"), ["No End"]);
  });

  it("does not look the church up when nothing is about to end", async () => {
    assert.deepEqual(await names("2027-01-01T05:30:00Z", "c2"), ["No End"]);
    assert.equal(loadChurch.mock.callCount(), 0);
  });
});
