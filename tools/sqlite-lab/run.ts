import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAttendanceDb } from "../../src/modules/attendance/db/context.js";
import { getDb } from "../../src/modules/attendance/db/index.js";
import { AttendanceRepo } from "../../src/modules/attendance/repositories/AttendanceRepo.js";
import { ServiceRepo } from "../../src/modules/attendance/repositories/ServiceRepo.js";
import { ServiceTimeRepo } from "../../src/modules/attendance/repositories/ServiceTimeRepo.js";
import { SessionRepo } from "../../src/modules/attendance/repositories/SessionRepo.js";
import { VisitRepo } from "../../src/modules/attendance/repositories/VisitRepo.js";
import { VisitSessionRepo } from "../../src/modules/attendance/repositories/VisitSessionRepo.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { createFile, reopen, restoreEmpty, snapshot, tables, type Store } from "./store.js";
import { startLocalhost, startMysql } from "./mysql.js";

assert.equal(process.env.SQLITE_LAB, "1");
assert.equal(process.env.TZ, "UTC");
await KyselyPool.withDatabases(new Map(), async () => assert.throws(getDb, /Missing database scope/));
const dir = mkdtempSync(join(tmpdir(), "attendance-lab-"));
const church = "churchA";
const other = "churchB";
const day = "2026-11-08";
const date = new Date(day);
const visits = new VisitRepo(),
  links = new VisitSessionRepo(),
  sessions = new SessionRepo();
const reports = new AttendanceRepo(),
  services = new ServiceRepo(),
  times = new ServiceTimeRepo();

async function seed(store: Store, id: string) {
  const rows = {
    campuses: { name: "Café 🌱", removed: 0 },
    services: { name: "Morning", campusId: id, removed: 0 },
    serviceTimes: { serviceId: id, name: "Early", dayOfWeek: 0, startTime: "08:30:00", removed: 0 },
    sessions: { groupId: id, serviceTimeId: id, sessionDate: day, notes: "leader's notes" },
    visits: { personId: id, serviceId: id, groupId: id, visitDate: day, checkinTime: day + " 08:31:09" },
    visitSessions: { visitId: id, sessionId: id },
    groupServiceTimes: { groupId: id, serviceTimeId: id },
    settings: { keyName: "demo", value: "00123" },
    labelTemplates: { name: "Example", width: "2.00", height: "1.50", isDefault: 1, content: "{}" },
    headcounts: { headcountDate: day, value: 17, serviceId: id, serviceTimeId: id, campusId: id },
  };
  for (const table of tables) {
    await store.db
      .withTables<{ settings: { id: string; churchId: string; keyName?: string; value?: string } }>()
      .insertInto(table)
      .values({ ...rows[table], id, churchId: id })
      .execute();
  }
}

async function replay(store: Store, id: string) {
  return withAttendanceDb(store, async () => {
    const results = [
      await services.loadWithCampus(id),
      await times.loadNamesWithCampusService(id),
      await sessions.loadByGroupIdWithNames(id, id),
      await visits.loadAllByDate(id, date, date),
      await links.loadForSession(id, id),
      await reports.loadTree(id),
      await reports.loadForPerson(id, id),
      await reports.loadSessionStatus(id, id, day),
      await reports.loadGroups(id, id, date),
      await reports.loadTrend(id, "0", "0", "0", "0"),
      await reports.loadGroupSummary(id, 5200),
    ];
    for (const rows of results) assert.equal(rows.length, 1);
    return results;
  });
}

async function exercise(store: Store, id: string) {
  await withAttendanceDb(store, async () => {
    const service = await services.save({ churchId: id, name: "Evening", campusId: id });
    const time = await times.save({ churchId: id, serviceId: service.id, name: "Late" });
    const session = await sessions.save({ churchId: id, groupId: id, serviceTimeId: time.id, sessionDate: date });
    const now = new Date();
    const visit = await visits.save({
      churchId: id,
      personId: "guest",
      serviceId: service.id,
      visitDate: now,
      checkinTime: now,
      securityCode: "0456",
      checkinType: "guest",
    });
    await links.save({ churchId: id, visitId: visit.id, sessionId: session.id });
    assert.equal((await links.loadForSession(id, session.id))[0].visit.personId, "guest");
    assert.equal((await visits.loadByCodeToday(id, "0456"))[0].id, visit.id);
    await visits.checkout(id, [visit.id], "Parent", "parent");
    assert.equal((await visits.loadByCodeToday(id, "0456")).length, 0);
    assert.equal((await visits.load(id, visit.id)).checkedOutBy, "Parent");
    await sessions.save({ ...session, notes: "changed" });
    await links.delete(id, id);
    await visits.delete(id, id);
    assert.equal(await visits.load(id, id), null);
    assert.equal((await sessions.load(id, session.id)).notes, "changed");
  });
}

const stores: Store[] = [];
function local(name: string, id: string) {
  const store = createFile(join(dir, name + ".sqlite"), id);
  stores.push(store);
  return store;
}
const mode = process.argv[2];
if (process.argv.length > 3 || (mode && mode !== "--mysql" && mode !== "--localhost")) {
  throw new Error("Usage: run.sh [--mysql | --localhost]");
}
const mysql = mode === "--localhost" ? await startLocalhost() : mode === "--mysql" ? await startMysql(dir) : undefined;
try {
  const source = mysql?.source ?? local("original", church);
  const second = mysql?.source ?? local("other", other);
  const target = mysql?.target ?? local("restored", church);
  const copy = local("export", church);
  await seed(source, church);
  await seed(second, other);
  const baseline = await snapshot(source, church);
  const control = await snapshot(second, other);
  const broken = structuredClone(baseline);
  broken.visitSessions[0].visitId = "missing";
  await assert.rejects(restoreEmpty(copy, church, broken), /FOREIGN KEY/);
  assert.equal((await snapshot(copy, church)).services.length, 0);
  await assert.rejects(restoreEmpty(copy, other, control), /strictly equal/);
  await restoreEmpty(copy, church, baseline);
  await assert.rejects(restoreEmpty(copy, church, baseline), /Nonempty/);
  assert.throws(() => local("export", church), /EEXIST/);
  await assert.rejects(
    withAttendanceDb(copy, async () => services.save({ churchId: other, name: "Wrong" })),
    /FOREIGN KEY/,
  );
  const [left, right, otherReads] = await Promise.all([
    replay(source, church),
    replay(copy, church),
    replay(second, other),
  ]);
  assert.deepEqual(left, right);
  assert.notDeepEqual(right, otherReads);
  console.log(
    "PASS: 10 tables, 11 replay queries, two churches, rejected wrong owner, invalid reference, overwrite and nonempty restore",
  );
  await exercise(copy, church);
  const changed = await snapshot(copy, church);
  assert.notDeepEqual(changed, baseline);
  await copy.db.destroy();
  stores.splice(stores.indexOf(copy), 1);
  const path = join(dir, "export.sqlite");
  assert.throws(() => reopen(path, other), assert.AssertionError);
  const reopened = reopen(path, church);
  stores.push(reopened);
  const durable = await snapshot(reopened, church);
  assert.deepEqual(durable, changed);
  await restoreEmpty(target, church, durable);
  assert.deepEqual(await snapshot(target, church), changed);
  assert.deepEqual(await snapshot(source, church), baseline);
  assert.deepEqual(await snapshot(second, other), control);
  await exercise(source, church);
  const burst = local("burst", church);
  await restoreEmpty(burst, church, baseline);
  await withAttendanceDb(burst, async () => {
    await Promise.all(
      Array.from({ length: 100 }, async (_, index) => {
        const visit = await visits.save({
          churchId: church,
          personId: "guest" + index,
          serviceId: church,
          visitDate: date,
        });
        await links.save({ churchId: church, visitId: visit.id, sessionId: church });
      }),
    );
    assert.equal((await links.loadForSession(church, church)).length, 101);
  });
  console.log("PASS: read-only reopen and 100 concurrent attendance operations on a single SQLite connection");
  console.log("PASS: check-in, checkout, update, delete and restore into fresh " + target.engine);
  if (!mysql) console.log("SQLite-only rehearsal. MySQL has NOT been verified.");
  console.log("Synthetic files:", dir);
} finally {
  await Promise.all(stores.map((s) => s.db.destroy()));
  await mysql?.stop();
}
