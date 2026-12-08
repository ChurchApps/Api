import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { DoingDatabase } from "../../db/DatabaseTypes.js";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb, withDoingConnection: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { TaskRepo } = await import("../TaskRepo.js");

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
  const db = new Kysely<DoingDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}

const run = async (groupIds?: string[]) => {
  const { db, queries } = capturingDb();
  getDb.mock.mockImplementation(() => db);
  await new TaskRepo().loadForPerson("C1", "P1", "Open", groupIds);
  assert.equal(queries.length, 1);
  return { sql: queries[0].sql.replace(/\s+/g, " "), parameters: queries[0].parameters };
};

// #1708: My Tasks in the app also lists tasks assigned to one of the member's groups.
describe("TaskRepo.loadForPerson", () => {
  it("includes tasks assigned to the caller's groups", async () => {
    const q = await run(["G1", "G2"]);
    assert.ok(q.sql.includes("(`assignedToType` = ? and `assignedToId` in (?, ?))"));
    for (const p of ["group", "G1", "G2"]) assertContainsEqual(q.parameters, p);
  });

  it("keeps the person-only query when the caller has no groups", async () => {
    const q = await run([]);
    assert.ok(!q.sql.includes("in ("));
    assert.ok(!q.parameters.includes("group"));
  });
});
