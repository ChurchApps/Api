import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { RoomRepo } = await import("../RoomRepo.js");
const { ResourceRepo } = await import("../ResourceRepo.js");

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

// #1508: choosing "No approval needed" on an existing room or resource must clear its approval group.
for (const [name, makeRepo] of [
  ["RoomRepo", () => new RoomRepo()],
  ["ResourceRepo", () => new ResourceRepo()]
] as const) {
  describe(`${name}.save clearing the approval group`, () => {
    for (const [label, value] of [["undefined", undefined], ["null", null]] as const) {
      it(`writes approvalGroupId = NULL when it is ${label}`, async () => {
        const { db, queries } = capturingDb();
        getDb.mock.mockImplementation(() => db);
        await makeRepo().save({ id: "item1", churchId: "church1", name: "Main Hall", approvalGroupId: value });
        assert.equal(queries.length, 1);
        assert.ok(queries[0].sql.includes("`approvalGroupId` = ?"));
        const cols = queries[0].sql.match(/`(\w+)` = \?/g).map((c) => c.replace(/[`= ?]/g, ""));
        assert.equal(queries[0].parameters[cols.indexOf("approvalGroupId")], null);
      });
    }
  });
}
