import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CompiledQuery, DatabaseConnection, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { MessagingDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...a: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
// apihelper ships untransformed ESM; stub the only symbol MessageRepo uses.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "msg_generated" } } });

const { MessageRepo } = await import("../MessageRepo.js");
const { sqliteSql } = await import("../../../../shared/infrastructure/demo/sqliteSql.js");

describe("MessageRepo.loadForConversationsPaginated", () => {
  it("loads the page for every conversation in a single query", async () => {
    const { db, queries } = capturingDb();
    getDb.mock.mockImplementation(() => db);
    await new MessageRepo().loadForConversationsPaginated("C1", ["CV1", "CV2", "CV3"], 2, 20);
    assert.equal(queries.length, 1);
    const parts = queries[0].sql.split(" UNION ALL ");
    assert.equal(parts.length, 3);
    for (const part of parts) {
      assert.equal(part, "SELECT * FROM (SELECT * FROM messages WHERE churchId=? AND conversationId=? ORDER BY timeSent DESC LIMIT ? OFFSET ?) AS pageRows");
    }
    assert.deepEqual(queries[0].parameters, [
      "C1", "CV1", 20, 20, "C1", "CV2", 20, 20, "C1", "CV3", 20, 20
    ]);
  });

  it("runs no query when there are no conversations", async () => {
    const { db, queries } = capturingDb();
    getDb.mock.mockImplementation(() => db);
    const result = await new MessageRepo().loadForConversationsPaginated("C1", []);
    assert.equal(queries.length, 0);
    assert.equal(result.size, 0);
  });

  it("groups rows by conversation, newest first, keeping database order for equal times", async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 9, 1, 12, m));
    const rows = [
      { id: "a2", conversationId: "CV1", timeSent: t(2) },
      { id: "b1", conversationId: "CV2", timeSent: t(5) },
      { id: "a1", conversationId: "CV1", timeSent: t(1) },
      { id: "a3", conversationId: "CV1", timeSent: t(3) },
      { id: "b2", conversationId: "CV2", timeSent: t(5) }
    ];
    const { db } = capturingDb(rows);
    getDb.mock.mockImplementation(() => db);
    const result = await new MessageRepo().loadForConversationsPaginated("C1", ["CV1", "CV2", "CV3"]);
    assert.deepEqual(result.get("CV1")!.map((r) => r.id), ["a3", "a2", "a1"]);
    assert.deepEqual(result.get("CV2")!.map((r) => r.id), ["b1", "b2"]);
    assert.equal(result.has("CV3"), false);
  });

  it("loads content with more conversations than SQLite allows in one compound SELECT", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE messages (id TEXT, churchId TEXT, conversationId TEXT, timeSent TEXT)");
      const ids = Array.from({ length: 1201 }, (_, i) => "CV" + i);
      const insert = sqlite.prepare("INSERT INTO messages VALUES (?, ?, ?, ?)");
      for (const [i, id] of ids.entries()) insert.run("m" + i, "C1", id, "2026-10-01 12:00:00");
      insert.run("other", "C2", "CV0", "2026-10-01 12:00:00");
      const { db, queries } = capturingDb([], (q) => sqlite.prepare(sqliteSql(q.sql)).all(...(q.parameters as (string | number)[])));
      getDb.mock.mockImplementation(() => db);
      const result = await new MessageRepo().loadForConversationsPaginated("C1", ids);
      assert.ok(queries.length > 1);
      assert.equal(result.size, ids.length);
      assert.deepEqual(result.get("CV0")!.map((r) => r.id), ["m0"]);
      assert.deepEqual(result.get("CV1200")!.map((r) => r.id), ["m1200"]);
    } finally {
      sqlite.close();
    }
  });
});

// A Kysely that compiles real MySQL but never connects; every statement it runs is recorded.
function capturingDb(rows: Record<string, unknown>[] = [], run?: (q: CompiledQuery) => unknown[]) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async (): Promise<DatabaseConnection> => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: (run ? run(q) : rows) as R[] };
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
