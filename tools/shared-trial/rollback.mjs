import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import mysql from "mysql2/promise";
import { registerLanguage } from "./language.mjs";

const identifier = (name) => {
  assert(/^[A-Za-z_][A-Za-z_0-9]*$/.test(name));
  return "`" + name + "`";
};
const id = () => randomBytes(6).toString("hex").slice(0, 11);
const fenced = "shared directory writer is fenced";

function rowDigest(row) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        row.map((value) => (value instanceof Uint8Array ? { hex: Buffer.from(value).toString("hex") } : value)),
      ),
    )
    .digest("hex");
}

function tableDigest(rows) {
  return createHash("sha256").update(rows.sort().join("\n")).digest("hex");
}

function normalizeMysql(value, field) {
  if (value === null) return value;
  if (field.columnType === mysql.Types.BIT) {
    assert.equal(value.length, 1);
    return value[0];
  }
  if (field.columnType === mysql.Types.LONGLONG) {
    assert(Number.isSafeInteger(Number(value)));
    return Number(value);
  }
  return value;
}

async function importTable(db, target, name) {
  const table = identifier(name);
  const select = db.prepare(`SELECT * FROM ${table}`);
  select.setReturnArrays(true);
  const columns = select
    .columns()
    .map(({ name }) => identifier(name))
    .join(",");
  const insert = `INSERT INTO ${table} (${columns}) VALUES ?`;
  const hashes = [];
  let batch = [];
  for (const row of select.iterate()) {
    hashes.push(rowDigest(row));
    batch.push(row.map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value)));
    if (batch.length === 64) {
      await target.query(insert, [batch]);
      batch = [];
    }
  }
  if (batch.length) await target.query(insert, [batch]);
  const [rows, fields] = await target.query({ sql: `SELECT ${columns} FROM ${table}`, rowsAsArray: true });
  assert.equal(rows.length, hashes.length, `Rollback row count for ${name}`);
  assert.equal(
    tableDigest(rows.map((row) => rowDigest(row.map((value, index) => normalizeMysql(value, fields[index]))))),
    tableDigest(hashes),
    `Rollback row values for ${name}`,
  );
  return rows.length;
}

// Trial clients may only write after the verified snapshot and activation commit together.
async function writeAccessLog(target, values) {
  await target.beginTransaction();
  try {
    const [[{ active }]] = await target.query("SELECT active FROM _rollbackWriter WHERE id=1 FOR UPDATE");
    if (!active) throw new Error(fenced);
    await target.execute("INSERT INTO accessLogs (id,userId,churchId,appName) VALUES (?,?,?,?)", values);
    await target.commit();
  } catch (error) {
    await target.rollback();
    throw error;
  }
}

export async function rollback(restored, config, ddl, dir) {
  assert(["localhost", "127.0.0.1"].includes(config.host), "Rollback MySQL must be on loopback");
  for (const table of ["users", "churches", "userChurches", "accessLogs"]) assert(ddl.has(table), table);
  for (const [table, sql] of ddl) {
    assert(sql.startsWith(`CREATE TABLE ${identifier(table)} (`));
    assert(/^\) ENGINE=InnoDB\b/m.test(sql), "Rollback requires transactional table " + table);
  }

  const file = join(dir, "rollback.sqlite");
  await backup(restored, file);
  const database = "shared_rollback_" + randomBytes(10).toString("hex");
  const connect = (selectedDatabase) =>
    mysql.createConnection({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      charset: "utf8mb4",
      dateStrings: true,
      timezone: "Z",
      supportBigNumbers: true,
      bigNumberStrings: true,
      jsonStrings: true,
      connectTimeout: 12000,
      database: selectedDatabase,
    });
  const sqlite = new DatabaseSync(file);
  let stale,
    snapshot,
    admin,
    target,
    observer,
    created = false;
  try {
    registerLanguage(sqlite);
    sqlite.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0;
      CREATE TABLE _rollbackFence (id INTEGER PRIMARY KEY, active INTEGER NOT NULL);
      INSERT INTO _rollbackFence VALUES(1,1)`);
    for (const [table] of ddl) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        sqlite.exec(`CREATE TRIGGER ${identifier("_rollback_" + operation + "_" + table)}
          BEFORE ${operation} ON ${identifier(table)}
          WHEN (SELECT active FROM _rollbackFence WHERE id=1) IS NOT 1
          BEGIN SELECT RAISE(ABORT,'${fenced}'); END`);
      }
    }

    admin = await connect();
    await admin.query(`CREATE DATABASE ${identifier(database)} CHARACTER SET utf8mb4`);
    created = true;
    await admin.query(`USE ${identifier(database)}`);
    for (const sql of ddl.values()) await admin.query(sql);
    await admin.query("CREATE TABLE _rollbackWriter (id INT PRIMARY KEY, active TINYINT NOT NULL) ENGINE=InnoDB");
    await admin.query("INSERT INTO _rollbackWriter VALUES(1,0)");
    observer = await connect(database);

    const user = id(),
      church = id(),
      link = id(),
      log = id(),
      deleted = id(),
      resumed = id();
    const email = `δοκιμή-${user}@example.invalid`;
    const churchName = "كنيسة · 교회 🌍";
    const userName = "Марія 山田";
    const appName = "Acceso · تسجيل";
    await assert.rejects(writeAccessLog(observer, [resumed, user, church, "premature"]), new RegExp(fenced));
    sqlite.exec("BEGIN IMMEDIATE");
    sqlite.prepare("INSERT INTO users (id,email,displayName) VALUES (?,?,?)").run(user, email, "Initial");
    sqlite.prepare("INSERT INTO churches (id,subDomain,name) VALUES (?,?,?)").run(church, "rb" + church, churchName);
    sqlite
      .prepare("INSERT INTO userChurches (id,userId,churchId,personId) VALUES (?,?,?,?)")
      .run(link, user, church, "RB_PERSON01");
    const addLog = sqlite.prepare("INSERT INTO accessLogs (id,userId,churchId,appName) VALUES (?,?,?,?)");
    addLog.run(log, user, church, "Initial");
    addLog.run(deleted, user, church, "Remove before rollback");
    sqlite.exec("COMMIT; BEGIN IMMEDIATE");
    sqlite.prepare("UPDATE users SET displayName=? WHERE id=?").run(userName, user);
    sqlite.prepare("UPDATE accessLogs SET appName=? WHERE id=?").run(appName, log);
    sqlite.prepare("DELETE FROM accessLogs WHERE id=?").run(deleted);
    sqlite.exec("COMMIT");

    stale = new DatabaseSync(file);
    registerLanguage(stale);
    stale.exec("BEGIN IMMEDIATE");
    stale.prepare("DELETE FROM users WHERE id=?").run(user);
    assert.throws(
      () => sqlite.exec("BEGIN IMMEDIATE"),
      (error) => error.errcode === 5,
    );
    stale.exec("ROLLBACK");
    const outageStart = performance.now();
    sqlite.exec("BEGIN IMMEDIATE; UPDATE _rollbackFence SET active=0 WHERE id=1; COMMIT");
    sqlite.close();
    const checkStale = () => {
      for (const sql of [
        "INSERT INTO accessLogs (id) VALUES (?)",
        "UPDATE accessLogs SET appName='stale' WHERE id=?",
        "DELETE FROM accessLogs WHERE id=?",
      ])
        assert.throws(() => stale.prepare(sql).run(sql.startsWith("INSERT") ? resumed : log), new RegExp(fenced));
    };
    checkStale();
    snapshot = new DatabaseSync(file, { readOnly: true });
    registerLanguage(snapshot);
    assert.equal(snapshot.prepare("PRAGMA integrity_check").get().integrity_check, "ok");

    target = await connect(database);
    await target.beginTransaction();
    await target.execute("INSERT INTO accessLogs (id,userId,churchId,appName) VALUES (?,?,?,?)", [
      log,
      user,
      church,
      appName,
    ]);
    const countLogs = async (conn) => (await conn.query("SELECT COUNT(*) n FROM accessLogs"))[0][0].n;
    assert.equal(Number(await countLogs(target)), 1);
    target.destroy();
    assert.equal(Number(await countLogs(observer)), 0);
    await assert.rejects(writeAccessLog(observer, [resumed, user, church, "premature"]), new RegExp(fenced));
    checkStale();

    target = await connect(database);
    await target.query("SET time_zone='+00:00'");
    await target.beginTransaction();
    let rows = 0;
    for (const table of ddl.keys()) rows += await importTable(snapshot, target, table);
    const [[directory]] = await target.execute(
      `SELECT u.email, u.displayName, c.name, l.personId, a.appName FROM users u
       JOIN userChurches l ON l.userId=u.id JOIN churches c ON c.id=l.churchId
       JOIN accessLogs a ON a.churchId=c.id AND a.userId=u.id
       WHERE u.id=? AND l.id=? AND a.id=?`,
      [user, link, log],
    );
    assert.equal(directory?.email, email);
    assert.equal(directory?.displayName, userName);
    assert.equal(directory?.name, churchName);
    assert.equal(directory?.personId, "RB_PERSON01");
    assert.equal(directory?.appName, appName);
    const [deletedRows] = await target.execute("SELECT id FROM accessLogs WHERE id=?", [deleted]);
    assert.equal(deletedRows.length, 0);
    const [[{ n: copiedLogs }]] = await target.query("SELECT COUNT(*) n FROM accessLogs");
    assert.equal(Number(await countLogs(observer)), 0);
    await target.query("UPDATE _rollbackWriter SET active=1 WHERE id=1");
    await target.commit();
    const outageMs = Math.round(performance.now() - outageStart);
    await writeAccessLog(observer, [resumed, user, church, "MySQL resumed"]);
    assert.equal(Number(await countLogs(observer)), Number(copiedLogs) + 1);
    checkStale();
    assert.equal(stale.prepare("SELECT count(*) n FROM accessLogs WHERE id=?").get(resumed).n, 0);
    return { tables: ddl.size, rows, outageMs };
  } finally {
    snapshot?.close();
    stale?.close();
    if (sqlite.isOpen) sqlite.close();
    target?.destroy();
    observer?.destroy();
    try {
      if (created) await admin.query(`DROP DATABASE ${identifier(database)}`);
    } finally {
      admin?.destroy();
    }
  }
}
