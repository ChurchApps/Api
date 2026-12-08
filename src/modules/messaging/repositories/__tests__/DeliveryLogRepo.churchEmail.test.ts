import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DatabaseConnection, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { MessagingDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...a: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "dl_generated" } } });

const { DeliveryLogRepo } = await import("../DeliveryLogRepo.js");

// Invite rows must not count toward the template allowance or grow it.
const COUNTED = ["email", "formFollowUp", "workflowEmail"];

describe("DeliveryLogRepo church-authored counts", () => {
  it("counts template, form follow-up, and workflow email, and leaves invites out", async () => {
    const { db, queries } = capturingDb([{ cnt: 0 }]);
    getDb.mock.mockImplementation(() => db);
    await new DeliveryLogRepo().countChurchEmailsSince("c1", new Date("2026-10-19T00:00:00Z"));
    assert.equal(queries.length, 1);
    // The first "email" is deliveryMethod; the rest are the counted content types.
    assert.deepEqual(contentTypes(queries[0].parameters), ["email", ...COUNTED]);
  });

  it("leaves invites out of the best-day allowance too", async () => {
    const { db, queries } = capturingDb([{ best: 0 }]);
    getDb.mock.mockImplementation(() => db);
    await new DeliveryLogRepo().bestChurchEmailDay("c1", new Date("2026-09-19T00:00:00Z"), new Date("2026-10-19T00:00:00Z"));
    assert.equal(queries.length, 1);
    assert.deepEqual(contentTypes(queries[0].parameters), COUNTED);
  });
});

describe("DeliveryLogRepo.loadFailuresByPerson", () => {
  it("selects only failed rows for one person in the church, newest first, limited, without message content", async () => {
    const { db, queries } = capturingDb([]);
    getDb.mock.mockImplementation(() => db);
    await new DeliveryLogRepo().loadFailuresByPerson("c1", "p1", 25);
    assert.equal(queries.length, 1);
    const { sql, parameters } = queries[0];
    assert.equal(sql, "select `attemptTime`, `deliveryMethod`, `deliveryAddress`, `errorMessage` from `deliveryLogs` where `churchId` = ? and `personId` = ? and `success` = ? order by `attemptTime` desc limit ?");
    assert.deepEqual(parameters, ["c1", "p1", false, 25]);
  });
});

function contentTypes(parameters: readonly unknown[]): string[] {
  return parameters.filter((p): p is string => p === "email" || p === "formFollowUp" || p === "invite" || p === "workflowEmail");
}

function capturingDb(rows: Record<string, unknown>[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async (): Promise<DatabaseConnection> => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<MessagingDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}
