import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { ResourceRepo } = await import("../ResourceRepo.js");

function capturingDb() {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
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

// #1659: clearing the quantity box on an existing resource must save it as empty, not keep the old number.
describe("ResourceRepo.save clearing the quantity", () => {
  for (const [label, value] of [["undefined", undefined], ["null", null]] as const) {
    it(`writes quantity = NULL when it is ${label}`, async () => {
      const { db, queries } = capturingDb();
      getDb.mock.mockImplementation(() => db);
      await new ResourceRepo().save({ id: "res1", churchId: "church1", name: "Projector", quantity: value });
      assert.equal(queries.length, 1);
      assert.ok(queries[0].sql.includes("`quantity` = ?"));
      const cols = queries[0].sql.match(/`(\w+)` = \?/g).map((c) => c.replace(/[`= ?]/g, ""));
      assert.equal(queries[0].parameters[cols.indexOf("quantity")], null);
    });
  }
});
