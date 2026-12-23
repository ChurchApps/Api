import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

// Issues #1168 / #1169: B1Admin's group Sessions tab loads GET /sessions?groupId=,
// which reads through loadByGroupIdWithNames. Without sessionDate the roll sheet
// prints a blank date, and without serviceTimeId "Print All Classes" never shows.

const db = sqliteFixture("attendance");

mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "tst" } } });

const { SessionRepo } = await import("../SessionRepo.js");

const CHURCH_ID = "tst1168";
const GROUP_ID = "tst1168g";

describe("SessionRepo.loadByGroupIdWithNames", () => {
  before(async () => {
    await cleanup();
    await db.insertInto("serviceTimes" as never).values({ id: "tst1168st", churchId: CHURCH_ID, serviceId: "tst1168s", name: "9:00 AM", removed: false } as never).execute();
    await db.insertInto("sessions" as never).values({ id: "tst1168a", churchId: CHURCH_ID, groupId: GROUP_ID, serviceTimeId: "tst1168st", sessionDate: "2026-09-27" } as never).execute();
  });

  after(async () => {
    await cleanup();
    await db.destroy();
  });

  it("returns the session date, service time, and group with the display name", async () => {
    const rows = await new SessionRepo().loadByGroupIdWithNames(CHURCH_ID, GROUP_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayName, "09/27/2026 - 9:00 AM");
    assert.equal(rows[0].groupId, GROUP_ID);
    assert.equal(rows[0].serviceTimeId, "tst1168st");
    assert.ok(rows[0].sessionDate);
  });

  it("finds every group's session at a service time on a day, whichever way the day was stored", async () => {
    await db.insertInto("sessions" as never).values({ id: "tst1168b", churchId: CHURCH_ID, groupId: "other", serviceTimeId: "tst1168st", sessionDate: "2026-09-27 00:00:00" } as never).execute();
    await db.insertInto("sessions" as never).values({ id: "tst1168c", churchId: CHURCH_ID, groupId: "other", serviceTimeId: "tst1168st", sessionDate: "2026-10-04" } as never).execute();
    const rows = await new SessionRepo().loadByServiceTimeDate(CHURCH_ID, "tst1168st", "2026-09-27");
    assert.deepEqual(rows.map((r) => r.id).sort(), ["tst1168a", "tst1168b"]);
  });

  it("stays scoped to the church", async () => {
    const rows = await new SessionRepo().loadByGroupIdWithNames("tst1168other", GROUP_ID);
    assert.equal(rows.length, 0);
  });
});

async function cleanup() {
  await sql`DELETE FROM sessions WHERE churchId = ${CHURCH_ID}`.execute(db);
  await sql`DELETE FROM serviceTimes WHERE churchId = ${CHURCH_ID}`.execute(db);
}
