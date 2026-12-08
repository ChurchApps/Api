import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { RoomRepo } = await import("../RoomRepo.js");
const { ResourceRepo } = await import("../ResourceRepo.js");

function capturingDb(rows: unknown[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: rows as R[] };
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
  getDb.mock.mockImplementation(() => db);
  return queries;
}

// #1593: rooms and resources carry an Active/Inactive flag so a retired item leaves the booking pickers but keeps its history.
for (const [table, makeRepo] of [
  ["rooms", () => new RoomRepo()],
  ["resources", () => new ResourceRepo()]
] as const) {
  describe(`${table} active flag`, () => {
    it("defaults a new item to active", async () => {
      const queries = capturingDb();
      await makeRepo().save({ churchId: "C1", name: "Chapel" });
      assert.match(queries[0].sql, new RegExp("insert into `" + table + "` \\(.*`active`"));
      assert.ok(queries[0].parameters.includes(true));
    });

    it("saves an item switched to inactive", async () => {
      const queries = capturingDb();
      await makeRepo().save({ id: "R1", churchId: "C1", name: "Chapel", active: false });
      assert.match(queries[0].sql, new RegExp("update `" + table + "` set .*`active` = \\?"));
      assert.ok(queries[0].parameters.includes(false));
    });

    it("returns active as a boolean so inactive items can be filtered", async () => {
      capturingDb([{ id: "R1", name: "Chapel", active: 0 }, { id: "R2", name: "Gym", active: 1 }]);
      const list = await makeRepo().loadAll("C1");
      assert.deepEqual(list.map((r) => r.active), [false, true]);
    });
  });
}
