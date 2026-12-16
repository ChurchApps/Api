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

describe("MembershipModuleGateway.loadIdsMatchingCondition date parts on the per-church SQLite store", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { sqliteSql } = await import("../../infrastructure/demo/sqliteSql.js");

  // Same date functions as deploy/church-store/store.cjs registers.
  const openStore = () => {
    const db = new DatabaseSync(":memory:");
    db.function("curdate", () => "2026-12-16");
    db.function("year", (x) => (x == null ? null : Number(String(x).slice(0, 4))));
    db.function("month", (x) => (x == null ? null : Number(String(x).slice(5, 7))));
    db.function("day", (x) => (x == null ? null : Number(String(x).slice(8, 10))));
    db.exec(`create table people(id text, churchId text, removed integer, anniversary text);
      insert into people values ('match','c1',0,'2010-12-16'),('other','c1',0,'2011-03-02'),('blank','c1',0,null);`);
    return db;
  };

  const run = async (datePart: string, value: string) => {
    const { db, queries } = capturingDb();
    getDbMock.mock.mockImplementation(() => db);
    await getMembershipModuleGateway().loadIdsMatchingCondition({ churchId: "c1", field: "anniversary", operator: "=", value, fieldData: JSON.stringify({ datePart }) });
    const store = openStore();
    try {
      return store.prepare(sqliteSql(queries[0].sql)).all(...(queries[0].parameters as (string | number | null)[])).map((r) => r.id);
    } finally {
      store.close();
    }
  };

  // 2010-12-16 is a Thursday: MySQL DAYOFWEEK gives 5 (Sunday = 1).
  for (const [datePart, value] of [["dayOfMonth", "16"], ["dayOfWeek", "5"], ["month", "12"], ["years", "16"]]) {
    it(`${datePart} = ${value} matches the person whose date has it`, async () => {
      assert.deepEqual(await run(datePart, value), ["match"]);
    });
  }

  it("a value that is not a number matches nobody", async () => {
    const { db, queries } = capturingDb();
    getDbMock.mock.mockImplementation(() => db);
    const ids = await getMembershipModuleGateway().loadIdsMatchingCondition({ churchId: "c1", field: "anniversary", operator: "=", value: "abc", fieldData: JSON.stringify({ datePart: "month" }) });
    assert.deepEqual(ids, []);
    assert.equal(queries.length, 0);
  });
});
