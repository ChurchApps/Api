import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import fs from "fs";
import path from "path";
import { Kysely, MysqlDialect, sql } from "kysely";
import { createPool } from "mysql2";

// Issue #1087: a donation recorded against a person but with no fundDonations
// allocation row disappeared from that person's giving history. Both the B1App
// member portal (GET /giving/donations/my) and B1Admin People > Donations
// (GET /giving/donations?personId=) read through loadByPersonId.

// The real giving database, without pulling in Environment/apihelper (ESM-only in Jest).
const db = buildDb();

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

const CHURCH_ID = "tst1087";
const PERSON_ID = "tst1087p";

describe("DonationRepo.loadByPersonId", () => {
  before(async () => {
    await cleanup();
    await db.insertInto("funds" as never).values({ id: "tst1087f", churchId: CHURCH_ID, name: "General", taxDeductible: true } as never).execute();
    await db.insertInto("donations" as never).values({ id: "tst1087da", churchId: CHURCH_ID, personId: PERSON_ID, donationDate: "2026-09-01", amount: 50, method: "Check", entryTime: "2026-09-01 10:00:00", status: "complete" } as never).execute();
    await db.insertInto("fundDonations" as never).values({ id: "tst1087fd", churchId: CHURCH_ID, donationId: "tst1087da", fundId: "tst1087f", amount: 50 } as never).execute();
    // Same person, but the fund allocation row is missing (e.g. batch entry where
    // the follow-up POST /funddonations never landed).
    await db.insertInto("donations" as never).values({ id: "tst1087db", churchId: CHURCH_ID, personId: PERSON_ID, donationDate: "2026-09-02", amount: 75, method: "Cash", entryTime: "2026-09-02 10:00:00", status: "complete" } as never).execute();
    // Issue #1248: a batch check to a non-tax-deductible (test) fund.
    await db.insertInto("funds" as never).values({ id: "tst1248f", churchId: CHURCH_ID, name: "Test Fund", taxDeductible: false } as never).execute();
    await db.insertInto("donations" as never).values({ id: "tst1248d", churchId: CHURCH_ID, personId: PERSON_ID, donationDate: "2026-09-20", amount: 2, method: "Check", entryTime: "2026-09-20 10:00:00" } as never).execute();
    await db.insertInto("fundDonations" as never).values({ id: "tst1248fd", churchId: CHURCH_ID, donationId: "tst1248d", fundId: "tst1248f", amount: 2 } as never).execute();
  });

  after(async () => {
    await cleanup();
    await db.destroy();
  });

  it("returns donations that have a fund allocation", async () => {
    const rows = await new DonationRepo().loadByPersonId(CHURCH_ID, PERSON_ID);
    assert.ok(rows.map((r) => r.id).includes("tst1087da"));
  });

  it("returns donations with no fund allocation row", async () => {
    const rows = await new DonationRepo().loadByPersonId(CHURCH_ID, PERSON_ID);
    assert.ok(rows.map((r) => r.id).includes("tst1087db"));
  });

  it("leaves out gifts to non-deductible funds by default (giving statements)", async () => {
    const rows = await new DonationRepo().loadByPersonId(CHURCH_ID, PERSON_ID);
    assert.ok(!rows.map((r) => r.id).includes("tst1248d"));
  });

  it("returns gifts to non-deductible funds when asked (person record)", async () => {
    const rows = await new DonationRepo().loadByPersonId(CHURCH_ID, PERSON_ID, true);
    const ids = rows.map((r) => r.id);
    for (const id of ["tst1087da", "tst1087db", "tst1248d"]) assert.ok(ids.includes(id), id);
  });

  it("stays scoped to the church", async () => {
    const rows = await new DonationRepo().loadByPersonId("tst1087other", PERSON_ID);
    assert.equal(rows.length, 0);
  });
});

async function cleanup() {
  await sql`DELETE FROM fundDonations WHERE churchId = ${CHURCH_ID}`.execute(db);
  await sql`DELETE FROM donations WHERE churchId = ${CHURCH_ID}`.execute(db);
  await sql`DELETE FROM funds WHERE churchId = ${CHURCH_ID}`.execute(db);
}

function buildDb(): Kysely<never> {
  const url = new URL(givingConnectionString());
  return new Kysely<never>({
    dialect: new MysqlDialect({
      pool: createPool({
        host: url.hostname,
        port: url.port ? parseInt(url.port, 10) : 3306,
        database: url.pathname.replace(/^\//, ""),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        connectionLimit: 2
      })
    })
  });
}

function givingConnectionString() {
  if (process.env.GIVING_CONNECTION_STRING) return process.env.GIVING_CONNECTION_STRING;
  const envFile = path.resolve(import.meta.dirname, "../../../../../.env");
  const match = fs.readFileSync(envFile, "utf8").match(/^GIVING_CONNECTION_STRING=(.*)$/m);
  if (!match) throw new Error("GIVING_CONNECTION_STRING not found in Api/.env");
  return match[1].trim();
}
