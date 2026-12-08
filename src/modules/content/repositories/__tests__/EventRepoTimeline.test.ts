import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { EventRepo } = await import("../EventRepo.js");
type EventRepo = InstanceType<typeof EventRepo>;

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

const run = async (fn: (repo: EventRepo) => Promise<unknown>) => {
  const { db, queries } = capturingDb();
  getDb.mock.mockImplementation(() => db);
  await fn(new EventRepo());
  assert.equal(queries.length, 1);
  return queries[0].sql.replace(/\s+/g, " ");
};

// The gate must be ANDed before the OR'd branches so curated calendars and eventIds can't bypass it.
describe("EventRepo timeline visibility", () => {
  it("guest with no groups only gets public events, even via curated calendars or eventIds", async () => {
    const q = await run((r) => r.loadTimeline("C1", [], ["E1"]));
    assert.match(q, /where churchId=\? AND visibility='public' AND \(\(/);
  });

  it("members also get private events from their own groups", async () => {
    const q = await run((r) => r.loadTimeline("C1", ["G1", "G2"], []));
    assert.match(q, /where churchId=\? AND \(visibility='public' OR groupId IN \(\?,\?\)\) AND \(\(/);
  });

  it("group timeline doesn't expose a group's private events to non-members", async () => {
    const q = await run((r) => r.loadTimelineGroup("C1", "CONF", [], ["E1"]));
    assert.match(q, /where churchId=\? AND visibility='public' AND \(\(/);
  });
});
