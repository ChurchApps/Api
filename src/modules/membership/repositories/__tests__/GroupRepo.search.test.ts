import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import fs from "fs";
import path from "path";
import { Kysely, MysqlDialect, sql } from "kysely";
import { createPool } from "mysql2";

// Production log: GET /membership/groups/search returned 500 ER_NO_SUCH_TABLE
// "membership.groupServiceTimes" — groupServiceTimes, serviceTimes and services live in
// the attendance database, so the service filter must be resolved there.

// The real membership and attendance databases, without pulling in Environment/apihelper (ESM-only in Jest).
const dbs: Record<string, Kysely<never>> = { membership: buildDb("MEMBERSHIP"), attendance: buildDb("ATTENDANCE") };

mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: (moduleName: string) => dbs[moduleName] } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { GroupRepo } = await import("../GroupRepo.js");

const CHURCH_ID = "tstgsrch";

it("matches MySQL for nullable SQLite group flags and leaves omitted flags unset", () => {
  const repo = new GroupRepo();
  const fields = ["trackAttendance", "attendanceReminders", "parentPickup", "printNametag"] as const;
  for (const value of [null, true, false]) {
    const group = repo.convertToModel(CHURCH_ID, Object.fromEntries(fields.map(field => [field, value])));
    for (const field of fields) assert.equal(group[field], value ?? false);
  }
  const partial = repo.convertToModel(CHURCH_ID, { id: "partial" });
  for (const field of fields) assert.equal(partial[field], undefined);
});

describe("GroupRepo.search", () => {
  before(async () => {
    await cleanup();
    await dbs.membership.insertInto("groups" as never).values([
      { id: "tstgsrchg1", churchId: CHURCH_ID, name: "Alpha", categoryName: "Kids", removed: 0 },
      { id: "tstgsrchg2", churchId: CHURCH_ID, name: "Bravo", categoryName: "Kids", removed: 0 },
      { id: "tstgsrchg3", churchId: CHURCH_ID, name: "Charlie", categoryName: "Adults", removed: 0 },
      { id: "tstgsrchg4", churchId: CHURCH_ID, name: "Delta", categoryName: "Adults", removed: 1 }
    ] as never).execute();
    await dbs.attendance.insertInto("services" as never).values([
      { id: "tstgsrchs1", churchId: CHURCH_ID, campusId: "tstgsrchc1", name: "Sunday", removed: 0 },
      { id: "tstgsrchs2", churchId: CHURCH_ID, campusId: "tstgsrchc2", name: "Sunday", removed: 0 }
    ] as never).execute();
    await dbs.attendance.insertInto("serviceTimes" as never).values([
      { id: "tstgsrcht1", churchId: CHURCH_ID, serviceId: "tstgsrchs1", name: "9am", removed: 0 },
      { id: "tstgsrcht2", churchId: CHURCH_ID, serviceId: "tstgsrchs2", name: "11am", removed: 0 }
    ] as never).execute();
    await dbs.attendance.insertInto("groupServiceTimes" as never).values([
      { id: "tstgsrchx1", churchId: CHURCH_ID, groupId: "tstgsrchg1", serviceTimeId: "tstgsrcht1" },
      { id: "tstgsrchx2", churchId: CHURCH_ID, groupId: "tstgsrchg2", serviceTimeId: "tstgsrcht2" },
      { id: "tstgsrchx3", churchId: CHURCH_ID, groupId: "tstgsrchg4", serviceTimeId: "tstgsrcht1" }
    ] as never).execute();
  });

  after(async () => {
    await cleanup();
    await dbs.membership.destroy();
    await dbs.attendance.destroy();
  });

  const names = (rows: { name?: string }[]) => rows.map((r) => r.name);

  it("returns every active group when no filter is set", async () => {
    assert.deepEqual(names(await new GroupRepo().search(CHURCH_ID, "0", "0", "0")), ["Alpha", "Bravo", "Charlie"]);
  });

  it("filters by service time", async () => {
    assert.deepEqual(names(await new GroupRepo().search(CHURCH_ID, "0", "0", "tstgsrcht1")), ["Alpha"]);
  });

  it("filters by service", async () => {
    assert.deepEqual(names(await new GroupRepo().search(CHURCH_ID, "0", "tstgsrchs2", "0")), ["Bravo"]);
  });

  it("filters by campus", async () => {
    assert.deepEqual(names(await new GroupRepo().search(CHURCH_ID, "tstgsrchc1", "0", "0")), ["Alpha"]);
  });

  it("returns nothing when no group meets at the service time", async () => {
    assert.deepEqual(await new GroupRepo().search(CHURCH_ID, "0", "0", "tstgsrchnone"), []);
  });
});

async function cleanup() {
  await sql`DELETE FROM \`groups\` WHERE churchId = ${CHURCH_ID}`.execute(dbs.membership);
  await sql`DELETE FROM groupServiceTimes WHERE churchId = ${CHURCH_ID}`.execute(dbs.attendance);
  await sql`DELETE FROM serviceTimes WHERE churchId = ${CHURCH_ID}`.execute(dbs.attendance);
  await sql`DELETE FROM services WHERE churchId = ${CHURCH_ID}`.execute(dbs.attendance);
}

function buildDb(prefix: string): Kysely<never> {
  const url = new URL(connectionString(prefix + "_CONNECTION_STRING"));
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

function connectionString(key: string) {
  if (process.env[key]) return process.env[key] as string;
  const envFile = path.resolve(import.meta.dirname, "../../../../../.env");
  const match = fs.readFileSync(envFile, "utf8").match(new RegExp("^" + key + "=(.*)$", "m"));
  if (!match) throw new Error(key + " not found in Api/.env");
  return match[1].trim();
}
