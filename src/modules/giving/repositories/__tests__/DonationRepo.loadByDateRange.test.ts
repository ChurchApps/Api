import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

// GET /giving/donations?startDate&endDate (giving statements) reads through loadByDateRange: one year, not the whole history.

const db = sqliteFixture("giving");

mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "tst" },
    DateHelper: { toMysqlDate: (d: Date) => d.toISOString() },
    ArrayHelper: { getOne: () => null }
  }
});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const { DonationRepo } = await import("../DonationRepo.js");

const CHURCH_ID = "tstrange";
const donation = (id: string, donationDate: string, status: string | null = "complete") =>
  ({ id, churchId: CHURCH_ID, donationDate, amount: 10, method: "Check", entryTime: donationDate + " 10:00:00", status }) as never;

describe("DonationRepo.loadByDateRange", () => {
  before(async () => {
    await cleanup();
    await db.insertInto("donations" as never).values([
      donation("tstrgBefor", "2025-12-31"),
      donation("tstrgFirst", "2026-01-01"),
      donation("tstrgLast", "2026-12-31", null),
      donation("tstrgAfter", "2027-01-01"),
      donation("tstrgPend", "2026-06-01", "pending")
    ]).execute();
  });

  after(async () => {
    await cleanup();
    await db.destroy();
  });

  it("returns complete gifts inside the range, both ends included, newest first", async () => {
    const rows = await new DonationRepo().loadByDateRange(CHURCH_ID, "2026-01-01", "2026-12-31");
    assert.deepEqual(rows.map((r) => r.id), ["tstrgLast", "tstrgFirst"]);
  });

  it("stays scoped to the church", async () => {
    assert.equal((await new DonationRepo().loadByDateRange("tstrangeother", "2026-01-01", "2026-12-31")).length, 0);
  });
});

async function cleanup() {
  await sql`DELETE FROM donations WHERE churchId = ${CHURCH_ID}`.execute(db);
}
