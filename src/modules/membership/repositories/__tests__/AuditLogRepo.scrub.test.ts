import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, describe, it, mock } from "node:test";
import { Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, type CompiledQuery, type DatabaseConnection, type QueryResult, DummyDriver } from "kysely";
import type { MembershipDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" } } });
const { AuditLogRepo } = await import("../AuditLogRepo.js");
const { sqliteSql } = await import("../../../../shared/infrastructure/demo/sqliteSql.js");

const sqlite = new DatabaseSync(":memory:");
sqlite.exec("CREATE TABLE auditLogs (id TEXT PRIMARY KEY, churchId TEXT, userId TEXT, category TEXT, action TEXT, entityType TEXT, details TEXT, created TEXT)");
let writes = 0;
// The production path: MySQL text from Kysely, translated for the church's SQLite file.
class SqliteDriver extends DummyDriver {
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
        const statement = sqlite.prepare(sqliteSql(q.sql));
        if (/^\s*select/i.test(q.sql)) return { rows: statement.all(...(q.parameters as string[])) as R[] };
        writes++;
        statement.run(...(q.parameters as string[]));
        return { rows: [] };
      },
      streamQuery: () => { throw new Error("not used"); }
    };
  }
}
const db = new Kysely<MembershipDatabase>({ dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new SqliteDriver(), createIntrospector: (k) => new MysqlIntrospector(k), createQueryCompiler: () => new MysqlQueryCompiler() } });
getDb.mock.mockImplementation(() => db);
after(() => sqlite.close());

const add = (id: string, action: string, entityType: string, details: object | null) =>
  sqlite.prepare("INSERT INTO auditLogs VALUES (?, 'c1', 'u1', 'cat', ?, ?, ?, '2026-12-01')").run(id, action, entityType, details && JSON.stringify(details));
const row = (id: string) => sqlite.prepare("SELECT * FROM auditLogs WHERE id=?").get(id) as Record<string, string>;

describe("AuditLogRepo.scrubCredentials", () => {
  beforeEach(() => { sqlite.exec("DELETE FROM auditLogs"); writes = 0; });

  it("drops the details of password and two-factor rows but keeps who and when", async () => {
    add("a", "user_post:/updatePassword", "user", { after: { currentPassword: "old-pw", newPassword: "new-pw" } });
    add("b", "user_post:/mfa/disable", "user", { after: { code: "ABCD-EFGH" } });
    await new AuditLogRepo().scrubCredentials();
    for (const id of ["a", "b"]) assert.equal(row(id).details, null);
    assert.deepEqual([row("a").userId, row("a").action, row("a").created], ["u1", "user_post:/updatePassword", "2026-12-01"]);
  });

  it("replaces only the credential fields on other routes", async () => {
    add("g", "gateway_saved", "gateway", { after: { provider: "stripe", privateKey: "[redacted]", webhookKey: "whsec" } });
    add("t", "texting_post:/providers", "texting", { after: [{ apiKey: "k", apiSecret: "s", fromNumber: "1" }] });
    add("w", "webhook_saved", "webhook", { after: { name: "Mail", connectorConfig: "{\"apiKey\":\"mc-key\"}" } });
    await new AuditLogRepo().scrubCredentials();
    assert.deepEqual(JSON.parse(row("g").details).after, { provider: "stripe", privateKey: "[redacted]", webhookKey: "[redacted]" });
    assert.deepEqual(JSON.parse(row("t").details).after, [{ apiKey: "[redacted]", apiSecret: "[redacted]", fromNumber: "1" }]);
    assert.deepEqual(JSON.parse(row("w").details).after, { name: "Mail", connectorConfig: "[redacted]" });
  });

  it("leaves other rows alone and writes nothing on the next run", async () => {
    const details = { after: { firstName: "Al", note: "currentPassword" } };
    add("p", "person_saved", "person", details);
    add("s", "password_changed", "user", { email: "a@b.c", method: "updatePassword" });
    add("a", "user_post:/updatePassword", "user", { after: { newPassword: "x" } });
    assert.equal(await new AuditLogRepo().scrubCredentials(), 1);
    assert.deepEqual(JSON.parse(row("p").details), details);
    assert.equal(JSON.parse(row("s").details).email, "a@b.c");
    assert.equal(await new AuditLogRepo().scrubCredentials(), 0);
    assert.equal(writes, 1);
  });

  it("works through more than one batch and stops at its nightly limit", async () => {
    for (let i = 0; i < 1100; i++) add("r" + i, "user_post:/updatePassword", "user", { after: { newPassword: "x" } });
    assert.equal(await new AuditLogRepo().scrubCredentials(), 1000);
    assert.equal(await new AuditLogRepo().scrubCredentials(), 100);
  });
});
