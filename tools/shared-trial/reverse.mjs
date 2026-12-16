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
    const { module, name, scope, columns, physical = name, sqliteSchema = "main" } = table;
    requireCondition(modules.includes(module) || module === "reporting", "Unknown shared table module");
    ident(name);
    const source = (ident(sqliteSchema) + "." + ident(physical)).toLowerCase();
    requireCondition(!physicalNames.has(source), "Duplicate SQLite table " + source);
    physicalNames.add(source);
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
  const schema = table.sqliteSchema ?? "main";
  const columnNames = sqlite.prepare("SELECT name FROM pragma_table_xinfo(?,?) ORDER BY cid").all(physical, schema);
  requireCondition(
    columnNames.length === table.columns.length && columnNames.every((c, index) => c.name === table.columns[index].name),
    "SQLite columns differ for " + label(table),
  );
  const stmt = sqlite.prepare("SELECT " + columnsFor(table) + " FROM " + ident(schema) + "." + ident(physical));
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

function destinations(configs, tables, connection, perSchema, dryRun) {
  const get = (module) => (configs instanceof Map ? configs.get(module) : configs?.[module]);
  const endpoint = connection ?? get("membership");
  const schemas = new Map();
  const endpoints = new Map();
  for (const module of new Set([...modules, ...tables.map((table) => table.module)])) {
    const config = get(module);
    requireCondition(config?.database && config.host && endpoint?.host, "Missing reverse MySQL config for " + module);
    requireCondition(
      config.host === endpoint.host && Number(config.port ?? 3306) === Number(endpoint.port ?? 3306),
      "Reverse sync requires one MySQL endpoint",
    );
    ident(config.database);
    schemas.set(module, config.database);
    if (!endpoints.has(config.database)) endpoints.set(config.database, config);
  }
  const keys = tables.map((table) => mysqlTable(table, schemas).toLowerCase());
  requireCondition(new Set(keys).size === keys.length, "Duplicate reverse MySQL table through a schema alias");
  if (!perSchema) return { schemas, groups: [{ endpoint, tables, databases: [...endpoints.keys()] }] };

  // On apply, also inspect schemas with no managed rows for foreign keys into
  // managed tables. A schema-scoped user might be the only one who can see them.
  const groups = new Map();
  if (!dryRun) {
    for (const [database, config] of endpoints) groups.set(database, { endpoint: config, tables: [], databases: [database] });
  }
  for (const table of tables) {
    const database = schemas.get(table.module);
    if (!groups.has(database)) groups.set(database, { endpoint: endpoints.get(database), tables: [], databases: [database] });
    groups.get(database).tables.push(table);
  }
  return { schemas, groups: [...groups.values()] };
}

async function checkMysqlLayout(db, schemas, tables) {
  const databases = [...new Set(schemas.values())];
  const key = (database, name) => database + "." + name;
  const [definitions] = tables.length ? await db.query(
    `SELECT c.TABLE_SCHEMA dbName,c.TABLE_NAME tableName,c.COLUMN_NAME columnName,
            c.DATA_TYPE kind,c.GENERATION_EXPRESSION generatedValue,t.ENGINE engine
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
       WHERE c.TABLE_SCHEMA IN (?)
       ORDER BY c.TABLE_SCHEMA,c.TABLE_NAME,c.ORDINAL_POSITION`,
    [databases],
  ) : [[]];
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
  }
  return sideEffects.map((row) => key(row.dbName, row.tableName));
}

async function checkMysqlLayouts(groups, schemas) {
  const sideEffects = new Set();
  for (const group of groups) {
    for (const name of await checkMysqlLayout(group.db, schemas, group.tables)) sideEffects.add(name);
  }
  for (const { tables } of groups) {
    for (const table of tables) {
      const name = schemas.get(table.module) + "." + table.name;
      requireCondition(!sideEffects.has(name), "MySQL table has triggers or foreign keys for " + label(table));
    }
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

async function beginMysql(endpoint, dryRun) {
  const { database: _database, connectionLimit: _connectionLimit, ...options } = endpoint;
  const db = await mysql.createConnection({
    ...options,
    charset: "utf8mb4",
    timezone: "Z",
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 12000,
  });
  try {
    await db.query("SET time_zone='+00:00'");
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    if (!dryRun) {
      const [[{ mode }]] = await db.query("SELECT @@SESSION.sql_mode AS mode");
      const strict = [...new Set([...mode.split(",").filter(Boolean), "STRICT_ALL_TABLES", "NO_AUTO_VALUE_ON_ZERO"])];
      await db.execute("SET SESSION sql_mode=?", [strict.join(",")]);
    }
    await db.query(dryRun ? "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY" : "START TRANSACTION");
    return db;
  } catch (error) {
    db.destroy();
    throw error;
  }
}

// Keep all writers and schema changes paused on both engines from before this
// call through verified MySQL activation. Only the default single connection
// commits across schemas atomically. Per-schema mode is for fenced recovery
// when each schema requires its own DSN. If any commit is uncertain, keep the
// fence and retry against the same authoritative SQLite and forward baseline.
export async function reverseShared(sqlite, configs, baseline, { dryRun = true, connection, perSchema = false } = {}) {
  requireCondition(baseline?.version === 1, "Invalid reverse baseline version");
  checkTables(baseline.tables);
  requireCondition(
    baseline.tables.every(({ before }) =>
      Number.isSafeInteger(before?.rows) && before.rows >= 0 && /^[a-f0-9]{64}$/.test(before.digest),
    ),
    "Invalid reverse baseline digest",
  );
  requireCondition(typeof dryRun === "boolean" && !sqlite.isTransaction, "Reverse sync requires its own SQLite transaction");
  requireCondition(typeof perSchema === "boolean" && !(perSchema && connection), "Invalid per-schema reverse options");
  const { groups, schemas } = destinations(configs, baseline.tables, connection, perSchema, dryRun);

  sqlite.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    for (const schema of new Set(baseline.tables.map((table) => table.sqliteSchema ?? "main"))) {
      requireCondition(
        sqlite.prepare("PRAGMA " + ident(schema) + ".integrity_check").all().every((result) => result.integrity_check === "ok"),
        "SQLite integrity check failed for " + schema,
      );
    }
    const source = new Map(baseline.tables.map((table) => [table, sqliteDigest(sqlite, table)]));
    for (const group of groups) group.db = await beginMysql(group.endpoint, dryRun);
    await checkMysqlLayouts(groups, schemas);

    for (const group of groups) {
      const items = [];
      for (const table of group.tables) {
        items.push({ table, sqlite: source.get(table), mysql: await mysqlDigest(group.db, schemas, table, !dryRun) });
      }
      group.changed = items.filter((item) => !same(item.mysql, item.sqlite));
      const drift = items.filter((item) => !same(item.mysql, item.table.before));
      group.alreadyApplied = !group.changed.length && drift.length > 0;
      // A resumed schema must match one complete state. A mixture within a
      // schema could not have resulted from one of this tool's transactions.
      requireCondition(
        group.alreadyApplied || drift.length === 0,
        "MySQL changed after the baseline in " + drift.map((item) => label(item.table)).join(", "),
      );
    }

    const pending = groups.filter((group) => group.changed.length);
    if (!dryRun && pending.length) {
      // All managed tables are now open under transaction-held metadata and
      // range locks. Verify every transaction before issuing the first COMMIT.
      await checkMysqlLayouts(groups, schemas);
      for (const { db, changed } of pending) {
        for (const item of changed) await replaceTable(sqlite, db, schemas, item.table);
        for (const item of changed) {
          requireCondition(
            same(await mysqlDigest(db, schemas, item.table, true), item.sqlite),
            "MySQL round-trip rows differ for " + label(item.table),
          );
        }
      }
      const committedSchemas = [];
      for (const group of pending) {
        try {
          await group.db.commit();
        } catch {
          throw Object.assign(
            new Error("MySQL commit outcome is uncertain. Keep writers fenced and retry from the same SQLite snapshot."),
            { code: "REVERSE_COMMIT_UNCERTAIN", committedSchemas, uncertainSchemas: group.databases },
          );
        }
        committedSchemas.push(...group.databases);
      }
    }
    return {
      tables: baseline.tables.length,
      rows: [...source.values()].reduce((total, item) => total + item.rows, 0),
      changedTables: pending.flatMap(({ changed }) => changed.map(({ table }) => label(table))),
      alreadyApplied: !pending.length && groups.some((group) => group.alreadyApplied),
      dryRun,
    };
  } catch (error) {
    // Driver messages can contain query parameters or conflicting row values.
    if (error.sqlState || error.sql) {
      throw Object.assign(new Error("MySQL reverse sync failed (" + error.code + ")"), { code: error.code });
    }
    throw error;
  } finally {
    await Promise.allSettled(groups.map(async ({ db }) => {
      if (!db) return;
      try {
        await db.rollback();
      } finally {
        db.destroy();
      }
    }));
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
  }
}
