import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

// Issue #1848: a person can end up with two attendance records for one group session
// (two leaders saving at once, or a second visit that day). The session badge, the
// sessions list count, and the dashboard room count must count people, not records,
// and records with no person (anonymized) must not count.

const db = sqliteFixture("attendance");

mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "tst" }, DateHelper: { toMysqlDate: mock.fn(), toMysqlDateOnly: mock.fn() } } });

const { VisitSessionRepo } = await import("../VisitSessionRepo.js");
const { SessionRepo } = await import("../SessionRepo.js");
const { AttendanceRepo } = await import("../AttendanceRepo.js");

const CHURCH_ID = "tst1848";
const GROUP_ID = "tst1848g";
const SESSION_ID = "tst1848s";

describe("attendance records with duplicates (#1848)", () => {
  before(async () => {
    await cleanup();
    await db.insertInto("services" as never).values({ id: "tst1848svc", churchId: CHURCH_ID, campusId: "tst1848c", name: "Sunday", removed: false } as never).execute();
    await db.insertInto("serviceTimes" as never).values({ id: "tst1848st", churchId: CHURCH_ID, serviceId: "tst1848svc", name: "9:00 AM", removed: false } as never).execute();
    await db.insertInto("sessions" as never).values({ id: SESSION_ID, churchId: CHURCH_ID, groupId: GROUP_ID, serviceTimeId: "tst1848st", sessionDate: "2026-12-13" } as never).execute();
    await db.insertInto("visits" as never).values([
      // p1 has two visits that day (kiosk + group), each with a record for the session.
      { id: "tst1848v1", churchId: CHURCH_ID, personId: "tst1848p1", serviceId: "tst1848svc", groupId: null, visitDate: "2026-12-13" },
      { id: "tst1848v2", churchId: CHURCH_ID, personId: "tst1848p1", serviceId: null, groupId: GROUP_ID, visitDate: "2026-12-13" },
      { id: "tst1848v3", churchId: CHURCH_ID, personId: "tst1848p2", serviceId: "tst1848svc", groupId: null, visitDate: "2026-12-13" },
      // An anonymized person's visit.
      { id: "tst1848v4", churchId: CHURCH_ID, personId: null, serviceId: "tst1848svc", groupId: null, visitDate: "2026-12-13" }
    ] as never).execute();
    await db.insertInto("visitSessions" as never).values([
      { id: "tst1848vs1", churchId: CHURCH_ID, visitId: "tst1848v1", sessionId: SESSION_ID },
      { id: "tst1848vs2", churchId: CHURCH_ID, visitId: "tst1848v2", sessionId: SESSION_ID },
      // p2 recorded twice on the same visit (two saves at once).
      { id: "tst1848vs3", churchId: CHURCH_ID, visitId: "tst1848v3", sessionId: SESSION_ID },
      { id: "tst1848vs4", churchId: CHURCH_ID, visitId: "tst1848v3", sessionId: SESSION_ID },
      { id: "tst1848vs5", churchId: CHURCH_ID, visitId: "tst1848v4", sessionId: SESSION_ID }
    ] as never).execute();
  });

  after(async () => {
    await cleanup();
    await db.destroy();
  });

  it("lists each person in a session once and skips records with no person", async () => {
    const rows = await new VisitSessionRepo().loadForSession(CHURCH_ID, SESSION_ID);
    assert.deepEqual(rows.map((r) => r.visit?.personId).sort(), ["tst1848p1", "tst1848p2"]);
  });

  it("counts people, not records, in the group's session list", async () => {
    const rows = await new SessionRepo().loadByGroupIdWithNames(CHURCH_ID, GROUP_ID);
    assert.equal(Number(rows[0].visitCount), 2);
  });

  it("returns one dashboard row per person per group", async () => {
    const rows = await new AttendanceRepo().loadGroups(CHURCH_ID, "0", new Date("2026-12-13T00:00:00Z"));
    assert.deepEqual(rows.map((r) => r.personId).sort(), ["tst1848p1", "tst1848p2"]);
  });

  it("finds every record a person has in a session, across all their visits", async () => {
    const rows = await new VisitSessionRepo().loadForSessionPersonAll(CHURCH_ID, SESSION_ID, "tst1848p1");
    assert.deepEqual(rows.map((r) => r.id).sort(), ["tst1848vs1", "tst1848vs2"]);
  });
});

async function cleanup() {
  for (const table of ["visitSessions", "visits", "sessions", "serviceTimes", "services"]) {
    await sql`DELETE FROM ${sql.table(table)} WHERE churchId = ${CHURCH_ID}`.execute(db);
  }
}
