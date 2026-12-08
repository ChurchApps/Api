import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { DynamicDatabase } from "../../infrastructure/KyselyPool.js";

const getDbMock = mock.fn((..._args: unknown[]): unknown => undefined);
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: (...args: unknown[]) => getDbMock(...args) } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: {} } });
mock.module("../../../modules/membership/helpers/GdprErasureHelper.js", { exports: { GdprErasureHelper: {} } });

const { getMembershipModuleGateway } = await import("../MembershipModuleGateway.js");

function capturingDb() {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: [{ id: "p1" }] as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<DynamicDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}

describe("MembershipModuleGateway.loadIdsMatchingCondition text operators", () => {
  const run = async (operator: string, value: string) => {
    const { db, queries } = capturingDb();
    getDbMock.mock.mockImplementation(() => db);
    const ids = await getMembershipModuleGateway().loadIdsMatchingCondition({ churchId: "c1", field: "email", operator, value });
    return { ids, sql: queries[0].sql, params: queries[0].parameters };
  };

  it("contains becomes LIKE %value%", async () => {
    const { ids, sql, params } = await run("contains", "@");
    assert.deepEqual(ids, ["p1"]);
    assert.ok(sql.includes("email LIKE ?"));
    assert.ok(params.includes("%@%"));
  });

  it("startsWith becomes LIKE value%", async () => {
    const { sql, params } = await run("startsWith", "don");
    assert.ok(sql.includes("email LIKE ?"));
    assert.ok(params.includes("don%"));
  });

  it("endsWith becomes LIKE %value", async () => {
    const { sql, params } = await run("endsWith", ".org");
    assert.ok(sql.includes("email LIKE ?"));
    assert.ok(params.includes("%.org"));
  });

  it("escapes LIKE wildcards in the value", async () => {
    const { params } = await run("contains", "50%_off");
    assert.ok(params.includes("%50\\%\\_off%"));
  });

  it("still rejects unknown operators", async () => {
    await assert.rejects(run("; DROP", "x"), (e: Error) => e.message.includes("Invalid condition operator"));
  });
});
