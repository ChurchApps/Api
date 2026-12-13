import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { tsImport } from "tsx/esm/api";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";

const { modules, sharedTable } = await tsImport("../../src/shared/infrastructure/demo/ChurchStore.ts", import.meta.url);
const { DatabaseUrlParser } = await tsImport("../../src/shared/helpers/DatabaseUrlParser.ts", import.meta.url);

const integer = new Set(["bigint", "int", "tinyint", "bit"]);
const real = new Set(["decimal", "float", "double"]);
const temporal = new Set(["date", "datetime", "timestamp", "time"]);
const binary = new Set(["binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob"]);
const supported = new Set([
  ...integer,
  ...real,
  ...temporal,
  ...binary,
  "char",
  "varchar",
  "enum",
  "json",
  "text",
  "mediumtext",
  "longtext",
]);
const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const churchFilter = "churchId=? AND CAST(churchId AS BINARY)=CAST(? AS BINARY)";

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function ident(name) {
  requireCondition(typeof name === "string" && identifierPattern.test(name), "Invalid schema identifier");
  return "`" + name + "`";
}

function label(table) {
  return table.module + "." + table.name;
}

function physical(table) {
  return lifecycle.physical(table.module, table.name);
}

function validateLayout(layout) {
  lifecycle.validateLayout(layout);
  for (const table of layout) {
    requireCondition(!sharedTable(table.module, table.name), "Layout includes a shared or unknown table");
    for (const c of table.columns) {
      requireCondition(supported.has(c.kind), "Unsupported column in " + label(table));
      requireCondition(
        [0, 1, false, true].includes(c.pk) && [0, 1, false, true].includes(c.required),
        "Invalid column constraints in " + label(table),
      );
      requireCondition(c.def == null || typeof c.def === "string", "Invalid column default in " + label(table));
    }
    for (const index of table.indexes) {
      requireCondition(typeof index.unique === "boolean", "Invalid index in " + label(table));
    }
  }
  requireCondition(
    modules.every((module) => layout.some((table) => table.module === module)),
    "Layout must cover all six modules",
  );
  return layout;
}

function decodeLayout(json, church) {
  let input;
  try {
    input = JSON.parse(json);
  } catch {
    throw new Error("Invalid JSON layout");
  }
  if (Array.isArray(input)) return validateLayout(input);
  requireCondition(input?.op === "create" && input.church === church, "Provision request church mismatch");
  return validateLayout(input.layout);
}

function databaseConfig(scratchSuffix) {
  let endpoint;
  const schemas = new Map();
  for (const module of modules) {
    const envName = module.toUpperCase() + "_CONNECTION_STRING";
    requireCondition(process.env[envName], "Missing " + envName);
    const { database, host, port, user, password } = DatabaseUrlParser.parseConnectionString(process.env[envName]);
    ident(database);
    const current = { host, port, user, password };
    endpoint ??= current;
    requireCondition(
      Object.keys(current).every((key) => current[key] === endpoint[key]),
      "The six schemas must use one MySQL endpoint and credential",
    );
    if (scratchSuffix) {
      requireCondition(["localhost", "127.0.0.1"].includes(host), "MySQL restore requires a loopback endpoint");
      requireCondition(
        database === module + "_" + scratchSuffix,
        "MySQL restore requires the explicitly named scratch schemas",
      );
    }
    schemas.set(module, database);
  }
  requireCondition(new Set(schemas.values()).size === modules.length, "Each module must use its own MySQL schema");
  return { endpoint, schemas };
}

function mysqlTable(table, schemas) {
  return ident(schemas.get(table.module)) + "." + ident(table.name);
}

async function checkMysqlLayout(db, schemas, layout, writing) {
  const [columns] = await db.query(
    `SELECT c.table_schema AS dbName, c.table_name AS tableName, c.column_name AS columnName,
        c.data_type AS kind, c.is_nullable='NO' AS required, c.column_key='PRI' AS pk,
        c.column_default AS def, c.generation_expression AS generatedValue, t.engine AS engine
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
      WHERE c.table_schema IN (?) AND EXISTS (
        SELECT 1 FROM information_schema.columns owner
        WHERE owner.table_schema=c.table_schema AND owner.table_name=c.table_name AND owner.column_name='churchId'
      )
      ORDER BY c.table_schema,c.table_name,c.ordinal_position`,
    [[...schemas.values()]],
  );
  const grouped = new Map();
  const moduleNames = new Map([...schemas].map(([module, schema]) => [schema, module]));
  for (const column of columns) {
    const module = moduleNames.get(column.dbName);
    if (sharedTable(module, column.tableName)) continue;
    const key = module + "." + column.tableName;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(column);
  }
  requireCondition(grouped.size === layout.length, "MySQL and SQLite local table inventories differ");
  const [indexes] = await db.query(
    `SELECT table_schema AS dbName, table_name AS tableName, 1-non_unique AS isUnique,
        GROUP_CONCAT(column_name ORDER BY seq_in_index) AS columnNames
      FROM information_schema.statistics
      WHERE table_schema IN (?) AND index_name!='PRIMARY'
      GROUP BY table_schema,table_name,index_name,non_unique`,
    [[...schemas.values()]],
  );
  const indexesByTable = new Map();
  for (const index of indexes) {
    const key = moduleNames.get(index.dbName) + "." + index.tableName;
    if (!grouped.has(key) || !index.columnNames) continue;
    if (!indexesByTable.has(key)) indexesByTable.set(key, []);
    indexesByTable.get(key).push({ unique: Boolean(index.isUnique), columns: index.columnNames.split(",") });
  }
  const indexSignature = (items) => JSON.stringify(items.map((i) => JSON.stringify([i.unique, i.columns])).sort());
  for (const table of layout) {
    const actual = grouped.get(label(table));
    requireCondition(actual?.length === table.columns.length, "MySQL columns differ for " + label(table));
    const byName = new Map(actual.map((column) => [column.columnName, column]));
    requireCondition(
      table.columns.every((c) => {
        const found = byName.get(c.name);
        return (
          found &&
          found.kind === c.kind &&
          Boolean(found.required) === Boolean(c.required) &&
          Boolean(found.pk) === Boolean(c.pk) &&
          (found.def ?? null) === (c.def ?? null) &&
          found.engine === "InnoDB" &&
          !found.generatedValue
        );
      }),
      "MySQL column definitions differ for " + label(table),
    );
    requireCondition(
      indexSignature(table.indexes) === indexSignature(indexesByTable.get(label(table)) ?? []),
      "MySQL indexes differ for " + label(table),
    );
  }
  if (!writing) return;
  const [sideEffects] = await db.query(
    `SELECT event_object_schema AS dbName, event_object_table AS tableName
      FROM information_schema.triggers WHERE event_object_schema IN (?)
      UNION ALL
      SELECT table_schema, table_name FROM information_schema.key_column_usage
      WHERE table_schema IN (?) AND referenced_table_name IS NOT NULL
      UNION ALL
      SELECT referenced_table_schema, referenced_table_name FROM information_schema.key_column_usage
      WHERE referenced_table_schema IN (?)`,
    Array.from({ length: 3 }, () => [...schemas.values()]),
  );
  requireCondition(
    !sideEffects.some((t) => grouped.has(moduleNames.get(t.dbName) + "." + t.tableName)),
    "MySQL restore cannot use church tables with triggers or foreign keys",
  );
}

const manifestSql = "CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)";

function checkSqlite(db, church) {
  const meta = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='manifest'").get();
  requireCondition(meta?.sql === manifestSql, "Invalid SQLite manifest schema");
  const rows = db.prepare("SELECT church, layout FROM manifest").all();
  requireCondition(rows.length === 1 && rows[0].church === church, "SQLite manifest church mismatch");
  const layout = decodeLayout(rows[0].layout, church);
  lifecycle.verify(db, church);
  return layout;
}

function initializeSqlite(db, church, layout) {
  db.exec(manifestSql);
  db.prepare("INSERT INTO manifest VALUES (?, ?)").run(church, JSON.stringify(layout));
  lifecycle.createTables(db, church, layout);
  db.exec("PRAGMA user_version=1");
}

function decimalKey(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  requireCondition(match, "Invalid numeric value");
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  return sign + coefficient + "e" + (BigInt(exponent) + BigInt(digits.length - coefficient.length - fraction.length));
}

function canonicalJson(value) {
  function order(node) {
    if (node === null || typeof node !== "object" || JSON.isRawJSON(node)) return node;
    if (Array.isArray(node)) return node.map(order);
    return Object.fromEntries(
      Object.keys(node)
        .sort()
        .map((key) => [key, order(node[key])]),
    );
  }
  try {
    const json = JSON.parse(value, (_key, part, context) =>
      typeof part === "number" ? JSON.rawJSON(decimalKey(context.source)) : part,
    );
    return JSON.stringify(order(json));
  } catch {
    throw new Error("Invalid JSON column value");
  }
}

function datetime(value) {
  const normalized = value.replace("T", " ").replace(/Z$/, "");
  return normalized.length === 10 ? normalized + " 00:00:00" : normalized;
}

// SQLite stores the API's literal input, while MySQL normalizes to the column's
// domain. A DATE has no clock, and a TIME with no seconds means exactly :00.
function temporalValue(value, kind) {
  if (kind === "date" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/.test(value)) return value.slice(0, 10);
  if (kind === "time" && /^-?\d{2,3}:\d{2}$/.test(value)) return value + ":00";
  return ["datetime", "timestamp"].includes(kind) ? datetime(value) : value;
}

function bitValue(value) {
  if (value instanceof Uint8Array) return BigInt("0x" + Buffer.from(value).toString("hex"));
  requireCondition(typeof value === "bigint" || Number.isSafeInteger(value), "Invalid BIT column value");
  return BigInt(value);
}

function canonical(value, column) {
  if (value === null) return null;
  if (column.kind === "bit") return String(bitValue(value));
  if (integer.has(column.kind) || real.has(column.kind)) return decimalKey(value);
  if (binary.has(column.kind)) {
    requireCondition(value instanceof Uint8Array, "Invalid binary value for " + column.name);
    return Buffer.from(value).toString("hex");
  }
  if (column.kind === "json") return canonicalJson(value);
  requireCondition(typeof value === "string", "Invalid SQLite text value for " + column.name);
  if (temporal.has(column.kind)) {
    const text = temporalValue(value, column.kind);
    return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
  }
  return value;
}

function sqliteValue(value, column) {
  if (value === null) return null;
  if (column.kind === "bit") return bitValue(value);
  if (integer.has(column.kind)) {
    const result = BigInt(value);
    requireCondition(
      result >= -(2n ** 63n) && result < 2n ** 63n,
      "MySQL integer exceeds SQLite range for " + column.name,
    );
    return result;
  }
  return value;
}

function mysqlValue(value, column) {
  if (value === null) return null;
  if (integer.has(column.kind)) return String(value);
  if (binary.has(column.kind)) return Buffer.from(value);
  if (temporal.has(column.kind)) return temporalValue(value, column.kind);
  return value;
}

const columnsFor = (table) => table.columns.map((column) => ident(column.name)).join(", ");

async function mysqlRows(db, schemas, table, church, lockId) {
  // MySQL formats fractional TIME values with their leading zeros. mysql2's
  // binary TIME decoder omits them, which can change the represented value.
  const columns = table.columns
    .map((column) => {
      const name = ident(column.name);
      return temporal.has(column.kind) ? "CAST(" + name + " AS CHAR CHARACTER SET ascii)" : name;
    })
    .join(", ");
  const [rows] = await db.execute(
    {
      sql:
        "SELECT " +
        columns +
        " FROM " +
        mysqlTable(table, schemas) +
        " WHERE " +
        churchFilter +
        (lockId === undefined ? "" : " AND id=? FOR UPDATE"),
      rowsAsArray: true,
    },
    lockId === undefined ? [church, church] : [church, church, lockId],
  );
  return rows;
}

function sqliteRows(db, table, church) {
  const stmt = db.prepare("SELECT " + columnsFor(table) + " FROM " + ident(physical(table)));
  stmt.setReadBigInts(true);
  stmt.setReturnArrays(true);
  const rows = stmt.all();
  const index = table.columns.findIndex((c) => c.name === "churchId");
  requireCondition(
    rows.every((row) => row[index] === church),
    "SQLite contains a different church in " + label(table),
  );
  return rows;
}

function canonicalRows(rows, table) {
  return rows.map((row) => JSON.stringify(row.map((value, i) => canonical(value, table.columns[i])))).sort();
}

function verifyTable(table, source, destination) {
  requireCondition(source.length === destination.length, "Row count mismatch in " + label(table));
  const expected = canonicalRows(source, table);
  const actual = canonicalRows(destination, table);
  requireCondition(
    expected.every((row, index) => row === actual[index]),
    "Row content mismatch in " + label(table),
  );
}

async function verify(db, schemas, sqlite, layout, church) {
  let rows = 0;
  for (const table of layout) {
    const fromMysql = await mysqlRows(db, schemas, table, church);
    verifyTable(table, fromMysql, sqliteRows(sqlite, table, church));
    rows += fromMysql.length;
  }
  return rows;
}

function readSqlite(path) {
  requireCondition(lstatSync(path).isFile(), "SQLite path must be a regular file");
  const db = new DatabaseSync(path, { readOnly: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function checkFile(path, mysqlDb, schemas, church, suppliedLayout) {
  const db = readSqlite(path);
  try {
    const layout = checkSqlite(db, church);
    if (suppliedLayout) {
      requireCondition(
        !lifecycle.planUpgrade(church, layout, suppliedLayout) &&
          !lifecycle.planUpgrade(church, suppliedLayout, layout),
        "SQLite manifest and supplied layout differ",
      );
    }
    await checkMysqlLayout(mysqlDb, schemas, layout, false);
    return { rows: await verify(mysqlDb, schemas, db, layout, church), tables: layout.length };
  } finally {
    db.close();
  }
}

async function exportSqlite(path, mysqlDb, schemas, church, layout) {
  if (existsSync(path)) return checkFile(path, mysqlDb, schemas, church, layout);
  await checkMysqlLayout(mysqlDb, schemas, layout, false);
  const temp = mkdtempSync(join(dirname(path), ".church-transfer-"));
  try {
    const file = join(temp, "church.sqlite");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    const sqlite = new DatabaseSync(file);
    try {
      sqlite.exec("BEGIN");
      initializeSqlite(sqlite, church, layout);
      for (const table of layout) {
        const placeholders = table.columns.map(() => "?").join(", ");
        const stmt = sqlite.prepare(
          "INSERT INTO " + ident(physical(table)) + " (" + columnsFor(table) + ") VALUES (" + placeholders + ")",
        );
        for (const row of await mysqlRows(mysqlDb, schemas, table, church)) {
          stmt.run(...row.map((value, index) => sqliteValue(value, table.columns[index])));
        }
      }
      sqlite.exec("COMMIT");
    } finally {
      sqlite.close();
    }
    const result = await checkFile(file, mysqlDb, schemas, church, layout);
    try {
      linkSync(file, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      return checkFile(path, mysqlDb, schemas, church, layout);
    }
    const parent = openSync(dirname(path), "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function insertMysqlRows(mysqlDb, schemas, table, rows) {
  const placeholders = table.columns.map((c) => (c.kind === "bit" ? "CAST(? AS UNSIGNED)" : "?")).join(", ");
  for (let start = 0; start < rows.length; start += 50) {
    const batch = rows.slice(start, start + 50);
    const values = batch.flatMap((row) => row.map((value, i) => mysqlValue(value, table.columns[i])));
    const sql =
      "INSERT INTO " +
      mysqlTable(table, schemas) +
      " (" +
      columnsFor(table) +
      ") VALUES " +
      batch.map(() => "(" + placeholders + ")").join(", ");
    await mysqlDb.execute(sql, values);
  }
}

async function restoreMysql(path, mysqlDb, schemas, church, scratchSuffix) {
  const sqlite = readSqlite(path);
  try {
    const layout = checkSqlite(sqlite, church);
    await checkMysqlLayout(mysqlDb, schemas, layout, true);
    console.error("Replacing rows for " + church + " in MySQL scratch schemas with suffix " + scratchSuffix);
    for (const table of layout) {
      const name = mysqlTable(table, schemas);
      const rows = sqliteRows(sqlite, table, church);
      await mysqlDb.execute("DELETE FROM " + name + " WHERE " + churchFilter, [church, church]);
      await insertMysqlRows(mysqlDb, schemas, table, rows);
    }
    return { rows: await verify(mysqlDb, schemas, sqlite, layout, church), tables: layout.length };
  } finally {
    sqlite.close();
  }
}

const usage = [
  "node --env-file=.env tools/church-store/transfer.mjs to-sqlite --church ID --sqlite FILE --layout JSON",
  "node --env-file=.env tools/church-store/transfer.mjs to-mysql --church ID --sqlite FILE --scratch-suffix NAME",
  "node --env-file=.env tools/church-store/transfer.mjs verify --church ID --sqlite FILE",
].join("\n");

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      church: { type: "string" },
      sqlite: { type: "string" },
      layout: { type: "string" },
      "scratch-suffix": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  requireCondition(positionals.length === 1 && ["to-sqlite", "to-mysql", "verify"].includes(command), usage);
  requireCondition(
    typeof values.church === "string" && lifecycle.idPattern.test(values.church) && values.sqlite,
    "Supply --church and --sqlite",
  );
  const writing = command === "to-mysql";
  const scratchSuffix = values["scratch-suffix"];
  requireCondition(
    writing
      ? typeof scratchSuffix === "string" && /^[A-Za-z0-9][A-Za-z0-9_]*$/.test(scratchSuffix)
      : scratchSuffix === undefined,
    "MySQL restore requires --scratch-suffix NAME",
  );
  requireCondition(
    command === "to-sqlite" ? values.layout : values.layout === undefined,
    "--layout JSON is required for to-sqlite",
  );
  const { endpoint, schemas } = databaseConfig(scratchSuffix);
  const path = resolve(values.sqlite);
  const db = await mysql.createConnection({
    ...endpoint,
    charset: "utf8mb4",
    timezone: "Z",
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  try {
    await db.query("SET time_zone='+00:00'");
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT" + (writing ? "" : ", READ ONLY"));
    let result;
    if (command === "to-sqlite") {
      const layout = decodeLayout(readFileSync(values.layout, "utf8"), values.church);
      result = await exportSqlite(path, db, schemas, values.church, layout);
    } else if (writing) {
      result = await restoreMysql(path, db, schemas, values.church, scratchSuffix);
    } else {
      result = await checkFile(path, db, schemas, values.church);
    }
    await db.commit();
    console.log("Verified " + result.rows + " rows across " + result.tables + " tables for " + values.church);
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

export {
  checkFile,
  checkMysqlLayout,
  checkSqlite,
  columnsFor,
  databaseConfig,
  exportSqlite,
  ident,
  insertMysqlRows,
  label,
  mysqlRows,
  mysqlTable,
  readSqlite,
  sqliteRows,
  verifyTable,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await run();
  } catch (error) {
    // MySQL errors can embed SQL and row data.
    console.error(
      error.sqlState ? "MySQL transfer failed (" + error.code + ", " + error.sqlState + ")" : error.message,
    );
    process.exitCode = 1;
  }
}
