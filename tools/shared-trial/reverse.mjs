import { createHash } from "node:crypto";
import mysql from "mysql2/promise";
import {
  canonicalRows,
  columnsFor,
  ident,
  insertMysqlRows,
  label,
  mysqlSelectColumns,
  mysqlTable,
  requireCondition,
} from "../church-store/transfer-core.mjs";
import { pendingDevices } from "./schema.mjs";

const modules = ["membership", "attendance", "doing", "giving", "content", "messaging", "commons"];
const scopes = { all: "", churchZero: " WHERE churchId='0'", pending: " WHERE " + pendingDevices };

function checkTables(tables) {
  requireCondition(Array.isArray(tables) && tables.length, "Missing shared table manifest");
  const physicalNames = new Set();
  for (const table of tables) {
    const { module, name, scope, columns, physical = name } = table;
    requireCondition(modules.includes(module) || module === "reporting", "Unknown shared table module");
    ident(name);
    ident(physical);
    requireCondition(!physicalNames.has(physical.toLowerCase()), "Duplicate SQLite table " + physical);
    physicalNames.add(physical.toLowerCase());
    requireCondition(!/^kysely_migration(?:_lock)?$/i.test(name), "Migration history must remain in MySQL");
    requireCondition(Object.hasOwn(scopes, scope), "Unknown scope for " + label(table));
    requireCondition(
      Array.isArray(columns) && columns.length && new Set(columns.map((c) => ident(c.name))).size === columns.length,
      "Invalid column manifest for " + label(table),
    );
    requireCondition(
      scope === "all" || columns.some((c) => c.name === "churchId"),
      "Missing scope column in " + label(table),
    );
  }
}

function sqliteRows(sqlite, table) {
  const physical = table.physical ?? table.name;
  const columnNames = sqlite.prepare("SELECT name FROM pragma_table_xinfo(?) ORDER BY cid").all(physical);
  requireCondition(
    columnNames.length === table.columns.length && columnNames.every((c, index) => c.name === table.columns[index].name),
    "SQLite columns differ for " + label(table),
  );
  const stmt = sqlite.prepare("SELECT " + columnsFor(table) + " FROM " + ident(physical));
  stmt.setReadBigInts(true);
  stmt.setReturnArrays(true);
  return stmt.iterate();
}

function checkScope(table, row, churchColumn) {
  if (table.scope === "all") return;
  const church = row[churchColumn];
  requireCondition(
    church === "0" || (table.scope === "pending" && (church === null || church === "")),
    "SQLite contains out-of-scope rows in " + label(table),
  );
}

function rowDigest(table) {
  let rows = 0;
  let sum = 0n;
  return {
    add(row) {
      // Sum independent SHA-256 hashes modulo 2^256. This preserves duplicate
      // counts and avoids collecting large tables solely to sort their hashes.
      const hex = createHash("sha256").update(canonicalRows([row], table)[0]).digest("hex");
      sum += BigInt("0x" + hex);
      rows++;
    },
    result: () => ({ rows, digest: BigInt.asUintN(256, sum).toString(16).padStart(64, "0") }),
  };
}

function sqliteDigest(sqlite, table) {
  const digest = rowDigest(table);
  const churchColumn = table.columns.findIndex((c) => c.name === "churchId");
  for (const row of sqliteRows(sqlite, table)) {
    checkScope(table, row, churchColumn);
    digest.add(row);
  }
  return digest.result();
}

function same(left, right) {
  return left.rows === right.rows && left.digest === right.digest;
}

// Capture from the unmodified forward copy. The baseline lets the restore
// detect writes to MySQL that occurred after that copy was taken.
export function captureReverseBaseline(sqlite, tables) {
  checkTables(tables);
  const started = !sqlite.isTransaction;
  if (started) sqlite.exec("BEGIN");
  try {
    return {
      version: 1,
      tables: tables.map((table) => ({ ...structuredClone(table), before: sqliteDigest(sqlite, table) })),
    };
  } finally {
    if (started) sqlite.exec("ROLLBACK");
  }
}

function destination(configs, tables, connection) {
  const get = (module) => (configs instanceof Map ? configs.get(module) : configs?.[module]);
  const endpoint = connection ?? get("membership");
  const schemas = new Map();
  for (const module of new Set([...modules, ...tables.map((table) => table.module)])) {
    const config = get(module);
    requireCondition(config?.database && config.host && endpoint?.host, "Missing reverse MySQL config for " + module);
    requireCondition(
      config.host === endpoint.host && Number(config.port ?? 3306) === Number(endpoint.port ?? 3306),
      "Reverse sync requires one MySQL endpoint for an atomic restore",
    );
    ident(config.database);
    schemas.set(module, config.database);
  }
  const keys = tables.map((table) => mysqlTable(table, schemas).toLowerCase());
  requireCondition(new Set(keys).size === keys.length, "Duplicate reverse MySQL table through a schema alias");
  return { endpoint, schemas };
}

async function checkMysqlLayout(db, schemas, tables) {
  const databases = [...new Set(schemas.values())];
  const key = (database, name) => database + "." + name;
  const [definitions] = await db.query(
    `SELECT c.TABLE_SCHEMA dbName,c.TABLE_NAME tableName,c.COLUMN_NAME columnName,
            c.DATA_TYPE kind,c.GENERATION_EXPRESSION generatedValue,t.ENGINE engine
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
       WHERE c.TABLE_SCHEMA IN (?)
       ORDER BY c.TABLE_SCHEMA,c.TABLE_NAME,c.ORDINAL_POSITION`,
    [databases],
  );
  const [sideEffects] = await db.query(
    `SELECT EVENT_OBJECT_SCHEMA dbName,EVENT_OBJECT_TABLE tableName FROM information_schema.TRIGGERS
       WHERE EVENT_OBJECT_SCHEMA IN (?)
       UNION ALL
       SELECT TABLE_SCHEMA,TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA IN (?) AND REFERENCED_TABLE_NAME IS NOT NULL
       UNION ALL
       SELECT REFERENCED_TABLE_SCHEMA,REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE REFERENCED_TABLE_SCHEMA IN (?)`,
    [databases, databases, databases],
  );
  const columns = new Map();
  for (const column of definitions) {
    const name = key(column.dbName, column.tableName);
    if (!columns.has(name)) columns.set(name, []);
    columns.get(name).push(column);
  }
  const sideEffectTables = new Set(sideEffects.map((row) => key(row.dbName, row.tableName)));
  for (const table of tables) {
    const name = key(schemas.get(table.module), table.name);
    const actual = columns.get(name);
    requireCondition(
      actual?.length === table.columns.length && actual.every((column, index) => {
        const expected = table.columns[index];
        return column.columnName === expected.name && column.kind === expected.kind &&
          column.engine === "InnoDB" && !column.generatedValue;
      }),
      "MySQL column definitions differ or table is not transactional for " + label(table),
    );
    requireCondition(!sideEffectTables.has(name), "MySQL table has triggers or foreign keys for " + label(table));
  }
}

async function mysqlDigest(db, schemas, table, lock) {
  const sql = "SELECT " + mysqlSelectColumns(table) + " FROM " + mysqlTable(table, schemas) +
    scopes[table.scope] + (lock ? " FOR UPDATE" : "");
  const digest = rowDigest(table);
  const stream = db.connection.query({ sql, rowsAsArray: true }).stream({ highWaterMark: 128 });
  for await (const row of stream) digest.add(row);
  return digest.result();
}

async function replaceTable(sqlite, db, schemas, table) {
  await db.query("DELETE FROM " + mysqlTable(table, schemas) + scopes[table.scope]);
  let batch = [];
  for (const row of sqliteRows(sqlite, table)) {
    batch.push(row);
    if (batch.length === 50) {
      await insertMysqlRows(db, schemas, table, batch);
      batch = [];
    }
  }
  if (batch.length) await insertMysqlRows(db, schemas, table, batch);
}

// Keep application writers paused on both engines from before this call until
// MySQL activation is verified. The write transaction also takes a SQLite
// RESERVED lock and InnoDB range locks while comparing and moving the data.
export async function reverseShared(sqlite, configs, baseline, { dryRun = true, connection } = {}) {
  requireCondition(baseline?.version === 1, "Invalid reverse baseline version");
  checkTables(baseline.tables);
  requireCondition(
    baseline.tables.every(({ before }) =>
      Number.isSafeInteger(before?.rows) && before.rows >= 0 && /^[a-f0-9]{64}$/.test(before.digest),
    ),
    "Invalid reverse baseline digest",
  );
  requireCondition(typeof dryRun === "boolean" && !sqlite.isTransaction, "Reverse sync requires its own SQLite transaction");
  const { endpoint, schemas } = destination(configs, baseline.tables, connection);

  sqlite.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
  let db;
  try {
    requireCondition(
      sqlite.prepare("PRAGMA integrity_check").all().every((result) => result.integrity_check === "ok"),
      "SQLite integrity check failed",
    );
    const plan = baseline.tables.map((table) => ({ table, sqlite: sqliteDigest(sqlite, table) }));
    const { database: _database, ...options } = endpoint;
    db = await mysql.createConnection({
      ...options,
      charset: "utf8mb4",
      timezone: "Z",
      dateStrings: true,
      jsonStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      connectTimeout: 12000,
    });
    await db.query("SET time_zone='+00:00'");
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    if (!dryRun) {
      const [[{ mode }]] = await db.query("SELECT @@SESSION.sql_mode AS mode");
      const strict = [...new Set([...mode.split(",").filter(Boolean), "STRICT_ALL_TABLES", "NO_AUTO_VALUE_ON_ZERO"])];
      await db.execute("SET SESSION sql_mode=?", [strict.join(",")]);
    }
    await db.query(dryRun ? "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY" : "START TRANSACTION");
    await checkMysqlLayout(db, schemas, baseline.tables);
    for (const item of plan) item.mysql = await mysqlDigest(db, schemas, item.table, !dryRun);

    const matchesSqlite = plan.every((item) => same(item.mysql, item.sqlite));
    const drift = plan.filter((item) => !same(item.mysql, item.table.before));
    requireCondition(
      matchesSqlite || drift.length === 0,
      "MySQL changed after the baseline in " + drift.map((item) => label(item.table)).join(", "),
    );
    const changed = plan.filter((item) => !same(item.mysql, item.sqlite));
    if (!dryRun && changed.length) {
      // Every table is now open under transaction-held metadata and range
      // locks. Recheck metadata before the first write.
      await checkMysqlLayout(db, schemas, baseline.tables);
      for (const item of changed) await replaceTable(sqlite, db, schemas, item.table);
      for (const item of changed) {
        requireCondition(
          same(await mysqlDigest(db, schemas, item.table, true), item.sqlite),
          "MySQL round-trip rows differ for " + label(item.table),
        );
      }
      await db.commit();
    }
    return {
      tables: plan.length,
      rows: plan.reduce((total, item) => total + item.sqlite.rows, 0),
      changedTables: changed.map((item) => label(item.table)),
      alreadyApplied: matchesSqlite && drift.length > 0,
      dryRun,
    };
  } catch (error) {
    // Driver messages can contain query parameters or conflicting row values.
    if (error.sqlState || error.sql) {
      throw Object.assign(new Error("MySQL reverse sync failed (" + error.code + ")"), { code: error.code });
    }
    throw error;
  } finally {
    await db?.rollback().catch(() => {});
    db?.destroy();
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
  }
}
