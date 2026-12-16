import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { sourceConfig } from "./copy.mjs";
import { v3IdentityIndexSql, registerLanguage } from "./language.mjs";
import { rollback } from "./rollback.mjs";

const types = {
  users: "id CHAR(11) PRIMARY KEY,email VARCHAR(191) UNIQUE,displayName VARCHAR(255)",
  churches: "id CHAR(11) PRIMARY KEY,subDomain VARCHAR(45),name VARCHAR(255)",
  userChurches: "id CHAR(11) PRIMARY KEY,userId CHAR(11),churchId CHAR(11),personId CHAR(11)",
  accessLogs: "id CHAR(11) PRIMARY KEY,userId CHAR(11),churchId CHAR(11),appName VARCHAR(45)",
  payloads: "id INTEGER PRIMARY KEY,flag BIT,number BIGINT,properties JSON,payload BLOB,loggedAt DATETIME",
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "shared-rollback-test-"));
  const db = new DatabaseSync(join(dir, "source.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ddl = new Map(
    Object.entries(types).map(([table, columns]) => [
      table,
      `CREATE TABLE \`${table}\` (\n${columns}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ]),
  );
  registerLanguage(db);
  for (const [table, columns] of Object.entries(types)) db.exec(`CREATE TABLE ${table} (${columns})`);
  for (const sql of v3IdentityIndexSql) db.exec(sql);
  return { db, ddl, dir };
}

const mysqlAvailable = !!process.env.MEMBERSHIP_CONNECTION_STRING;
test(
  "rollback restores post-cutover writes and typed data before resuming the MySQL writer",
  { skip: !mysqlAvailable },
  async (t) => {
    const { db, ddl, dir } = fixture(t);
    db.prepare("INSERT INTO payloads VALUES (?,?,?,?,?,?)").run(
      1,
      1,
      250000000000,
      '{"字": "🌍"}',
      Buffer.from([0, 255]),
      "2026-12-15 21:14:00",
    );
    const result = await rollback(db, sourceConfig("membership", false), ddl, dir);
    assert.equal(result.tables, 5);
    assert.equal(result.rows, 5);
    assert(result.outageMs >= 0);
    assert.equal(db.prepare("SELECT count(*) n FROM users").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM payloads").get().n, 1);
  },
);

test(
  "rollback fails closed when MySQL collation merges distinct SQLite identities",
  { skip: !mysqlAvailable },
  async (t) => {
    const { db, ddl, dir } = fixture(t);
    const insert = db.prepare("INSERT INTO users (id,email) VALUES (?,?)");
    insert.run("FIXTURE0001", "cote@example.invalid");
    insert.run("FIXTURE0002", "côté@example.invalid");
    await assert.rejects(rollback(db, sourceConfig("membership", false), ddl, dir), { code: "ER_DUP_ENTRY" });
    const frozen = new DatabaseSync(join(dir, "rollback.sqlite"));
    try {
      registerLanguage(frozen);
      assert.throws(() => frozen.prepare("DELETE FROM users").run(), /writer is fenced/);
      assert.equal(frozen.prepare("SELECT count(*) n FROM users").get().n, 3);
    } finally {
      frozen.close();
    }
    assert.equal(db.prepare("SELECT count(*) n FROM users").get().n, 2);
  },
);

test("rollback rejects a non-loopback MySQL destination before opening it", async () => {
  await assert.rejects(rollback(null, { host: "example.invalid" }), /must be on loopback/);
});
