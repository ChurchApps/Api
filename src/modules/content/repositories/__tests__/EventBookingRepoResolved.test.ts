import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { EventBookingRepo } = await import("../EventBookingRepo.js");
type EventBookingRepo = InstanceType<typeof EventBookingRepo>;

function capturingDb() {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async (q: CompiledQuery) => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: [] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<ContentDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}

const run = async (fn: (repo: EventBookingRepo) => Promise<unknown>) => {
  const { db, queries } = capturingDb();
  getDb.mock.mockImplementation(() => db);
  await fn(new EventBookingRepo());
  assert.equal(queries.length, 1);
  return queries[0].sql.replace(/\s+/g, " ");
};

// #1488: approvals history lists decided room/resource requests, most recently decided first.
describe("EventBookingRepo.loadResolved", () => {
  it("returns approved and rejected bookings with the same joins as pending", async () => {
    const q = await run((r) => r.loadResolved("C1"));
    assert.match(q, /inner join `events` on `events`.`id` = `eventBookings`.`eventId`/);
    assert.match(q, /`rooms`.`approvalGroupId` as `roomApprovalGroupId`/);
    assert.match(q, /where `eventBookings`.`churchId` = \? and `eventBookings`.`status` in \(\?, \?\) order by `eventBookings`.`resolvedDate` desc/);
  });
});
