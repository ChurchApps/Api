// A disposable shadow copy. Source connections are read-only and never used by the API under test.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import profiles from "aws-ssl-profiles";
import { sharedTable, modules } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { pendingDevices } from "./schema.mjs";
import { emailKey, emailLookupKey } from "./language.mjs";
import { DatabaseUrlParser } from "../../src/shared/helpers/DatabaseUrlParser.ts";
export const schemas = [...modules, "commons", "reporting"];
export const ident = (s) => {
  assert(/^[A-Za-z_][A-Za-z_0-9]*$/.test(s));
  return '"' + s + '"';
};
export function sourceConfig(name, demo) {
  assert(schemas.includes(name));
  const url = demo
    ? execFileSync(
        "aws",
        [
          "ssm",
          "get-parameter",
          "--name",
          "/demo/" + name + "Api/connectionString",
          "--with-decryption",
          "--query",
          "Parameter.Value",
          "--output",
          "text",
        ],
        { encoding: "utf8" }
      ).trim()
    : process.env[name.toUpperCase() + "_CONNECTION_STRING"];
  const config = DatabaseUrlParser.parseConnectionString(url);
  if (!demo) assert(["localhost", "127.0.0.1"].includes(config.host));
  else {
    assert(/demo/i.test(config.database + " " + config.host) && !/prod/i.test(config.database + " " + config.host));
    config.ssl = { ca: profiles.ca, rejectUnauthorized: true, verifyIdentity: true };
  }
  return config;
}
function declaration(c) {
  const kind = c.k;
  const type = /^(tinyint|smallint|mediumint|int|bigint)$/.test(kind)
    ? "INTEGER"
    : /^(double|float)$/.test(kind)
      ? "REAL"
      : /^(blob|varbinary|binary|longblob)$/.test(kind)
        ? "BLOB"
        : ["date", "datetime", "timestamp", "bit"].includes(kind)
          ? kind.toUpperCase()
          : kind === "json"
            ? "JSON_TEXT"
            : "TEXT";
  let result = ident(c.c) + " " + type;
  if (type === "TEXT" && c.coll?.endsWith("_ci")) result += " COLLATE NOCASE";
  if (c.nullable === "NO") result += " NOT NULL";
  if (c.d != null) {
    const value = String(c.d);
    result +=
      " DEFAULT " +
      (/^current_timestamp(?:\(\d*\))?$/i.test(value)
        ? "CURRENT_TIMESTAMP"
        : /^b'[01]'$/.test(value)
          ? value[2]
          : "'" + value.replaceAll("'", "''") + "'");
  }
  return result;
}
const line = (row) =>
  JSON.stringify(row, (_k, x) => (x instanceof Uint8Array ? { bytes: Buffer.from(x).toString("hex") } : x)) + "\n";
const verseTable = "bibleVerseTexts";
const readColumns = `
  SELECT c.TABLE_NAME t,c.COLUMN_NAME c,c.DATA_TYPE k,c.COLUMN_DEFAULT d,c.IS_NULLABLE nullable,c.COLLATION_NAME coll
  FROM information_schema.COLUMNS c
  JOIN information_schema.TABLES b ON b.TABLE_SCHEMA=c.TABLE_SCHEMA AND b.TABLE_NAME=c.TABLE_NAME
  WHERE c.TABLE_SCHEMA=DATABASE() AND b.TABLE_TYPE='BASE TABLE'
`;

async function readSource(config) {
  const db = await mysql.createConnection({
    ...config,
    charset: "utf8mb4",
    dateStrings: true,
    timezone: "Z",
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    connectTimeout: 12000,
  });
  try {
    await db.query("SET time_zone='+00:00'");
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    return db;
  } catch (error) {
    db.destroy();
    throw error;
  }
}

async function* readRows(db, table, cols, suffix) {
  const sql = "SELECT " + cols.map(({ c }) => "`" + c + "`").join(",") + " FROM `" + table + "`" + suffix;
  const stream = db.connection.query({ sql, rowsAsArray: true }).stream({ highWaterMark: 128 });
  for await (const row of stream) {
    yield row.map((v, i) => {
      if (v === null) return null;
      if (cols[i].k === "bit") {
        assert(v.length === 1);
        return v[0];
      }
      if (cols[i].k === "bigint") {
        assert(Number.isSafeInteger(Number(v)));
        return Number(v);
      }
      if (Buffer.isBuffer(v)) return new Uint8Array(v);
      return v;
    });
  }
}

const verseOrder = " ORDER BY `id`";
const verseHash = (cols) => createHash("sha256").update(line(cols.map(({ c, k }) => [c, k])));

export async function verifyVerseSource(config, expected) {
  assert(Number.isSafeInteger(expected?.count) && expected.count >= 0 && /^[a-f0-9]{64}$/.test(expected.digest), "Invalid verse digest");
  const db = await readSource(config);
  try {
    const [cols] = await db.query(readColumns + " AND c.TABLE_NAME=? ORDER BY c.ORDINAL_POSITION", [verseTable]);
    assert(cols.some(({ c }) => c === "id"), "Missing verse table or ID");
    const hash = verseHash(cols);
    let count = 0;
    for await (const row of readRows(db, verseTable, cols, verseOrder)) {
      hash.update(line(row));
      count++;
    }
    await db.rollback();
    assert(count === expected.count && hash.digest("hex") === expected.digest, "MySQL Bible verse texts changed after export");
  } finally {
    db.destroy();
  }
}

async function checkLegacyLogins(db, sqlite, emails) {
  if (!emails.length) return;
  sqlite.function("shared_email_lookup_key", { deterministic: true }, emailLookupKey);
  const target = sqlite.prepare("SELECT id FROM users WHERE shared_email_lookup_key(email)=shared_email_lookup_key(?)");
  for (const email of emails) {
    const typed = email.trim();
    if (!typed) continue;
    for (const input of new Set([typed, typed.toLowerCase(), typed.toUpperCase()])) {
      const [source] = await db.query("SELECT id FROM users WHERE email=?", [input]);
      const rows = target.all(input);
      assert(source.length <= 1 && rows.length === source.length && rows[0]?.id === source[0]?.id, "Legacy email lookup changed");
    }
  }
}

async function checkActiveChurchRoutes(db) {
  // MySQL groups under the same column collation used by ChurchRepo lookup.
  // With one source owner per label, the row digest and SQLite unique index
  // verify that the copied label still resolves to the same stable ID.
  const [duplicates] = await db.query(`
    SELECT 1 FROM churches
    WHERE archivedDate IS NULL AND subDomain IS NOT NULL AND subDomain<>''
    GROUP BY subDomain HAVING COUNT(*) > 1 LIMIT 1
  `);
  assert(duplicates.length === 0, "Ambiguous active church route in MySQL");
}

async function copyTable(db, sqlite, name, table, cols, indexes, pending, orderedVerses) {
  const physical = ident(table.startsWith("kysely_") ? name + "_" + table : table);
  const ddl = cols.map(declaration);
  const primary = indexes.filter((i) => i.k === "PRIMARY").map((i) => ident(i.c));
  if (orderedVerses) assert(primary.length === 1 && primary[0] === ident("id"), "Unexpected verse primary key");
  if (primary.length) ddl.push("PRIMARY KEY (" + primary.join(",") + ")");
  if (pending) ddl.push("CHECK " + pendingDevices);
  sqlite.exec("CREATE TABLE " + physical + " (" + ddl.join(",") + ")");
  const insert = sqlite.prepare("INSERT INTO " + physical + " VALUES (" + cols.map(() => "?").join(",") + ")");
  const scope = pending ? " WHERE " + pendingDevices : sharedTable(name, table) ? "" : " WHERE churchId='0'";
  const before = orderedVerses ? verseHash(cols) : createHash("sha256");
  const after = orderedVerses ? verseHash(cols) : createHash("sha256");
  const emailColumn = name === "membership" && table === "users" ? cols.findIndex((c) => c.c === "email") : -1;
  const legacyEmails = [];
  let n = 0;
  for await (const normalized of readRows(db, table, cols, scope + (orderedVerses ? verseOrder : ""))) {
    before.update(line(normalized));
    insert.run(...normalized);
    const email = normalized[emailColumn];
    if (email && emailKey(email) === null) legacyEmails.push(email);
    n++;
  }
  const read = sqlite.prepare("SELECT * FROM " + physical + " ORDER BY rowid");
  read.setReturnArrays(true);
  let seen = 0;
  for (const row of read.iterate()) {
    after.update(line(row));
    seen++;
  }
  assert.equal(seen, n);
  const digest = before.digest("hex");
  assert(digest === after.digest("hex"), "row digest");
  await checkLegacyLogins(db, sqlite, legacyEmails);
  if (name === "membership" && table === "churches") await checkActiveChurchRoutes(db);
  for (const key of new Set(indexes.map((i) => i.k))) {
    if (key === "PRIMARY") continue;
    const group = indexes.filter((i) => i.k === key);
    assert(group.every((i) => i.c && (!i.prefix || Number(i.nonunique))));
    sqlite.exec(
      "CREATE " +
        (Number(group[0].nonunique) ? "" : "UNIQUE ") +
        "INDEX " +
        ident("idx_" + name + "_" + table + "_" + group[0].seqid) +
        " ON " +
        physical +
        " (" +
        group.map((i) => ident(i.c)).join(",") +
        ")"
    );
  }
  return { count: n, digest };
}
export async function copy(sqlite, demo, phase, layout, rollbackDdl, getConfig = sourceConfig, manifest, { verses } = {}) {
  assert(verses === undefined || verses === "skip" || verses === "only", "Unknown verse copy mode");
  let total = 0,
    tables = 0;
  let verseDigest;
  const seen = new Set();
  for (const name of verses === "only" ? ["content"] : schemas) {
    phase("connect." + name);
    const config = getConfig(name, demo);
    const key = config.host + ":" + config.port + "/" + config.database;
    if (seen.has(key)) {
      assert(name === "reporting");
      console.log("reporting uses an existing source");
      continue;
    }
    let db;
    try {
      db = await readSource(config);
      seen.add(key);
      const [columns] = await db.query(
        readColumns + " ORDER BY c.TABLE_NAME,c.ORDINAL_POSITION"
      );
      const [indexes] = await db.query(
        "SELECT TABLE_NAME t,INDEX_NAME k,COLUMN_NAME c,NON_UNIQUE nonunique,SUB_PART prefix FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX"
      );
      indexes.forEach((r, i) => (r.seqid = i));
      let count = 0,
        rows = 0;
      for (const table of new Set(columns.map((c) => c.t))) {
        const isVerse = name === "content" && table === verseTable;
        if ((verses === "skip" && isVerse) || (verses === "only" && !isVerse)) continue;
        const pending = name === "messaging" && table === "devices";
        if (!sharedTable(name, table)) {
          const cols = columns.filter((c) => c.t === table);
          const ix = indexes.filter((i) => i.t === table);
          ident(table);
          if (!cols.some((c) => c.c === "churchId")) {
            const [[{ n }]] = await db.query("SELECT COUNT(*) AS n FROM " + "\x60" + table + "\x60");
            console.log("Review unclassified table", name, table, Number(n));
            continue;
          }
          const sharedRoles = name === "membership" && ["roles", "roleMembers", "rolePermissions"].includes(table);
          const [[{ n }]] = await db.query(
            "SELECT COUNT(*) AS n FROM " +
              "\x60" +
              table +
              "\x60" +
              " WHERE churchId IS NULL OR churchId=''" +
              (sharedRoles ? "" : " OR churchId='0'")
          );
          if (Number(n) && !pending) console.log("Review unscoped rows", name, table, Number(n));
          layout.push({
            module: name,
            name: table,
            columns: cols.map((c) => ({
              name: c.c,
              kind: c.k,
              required: c.nullable === "NO",
              pk: ix.some((i) => i.k === "PRIMARY" && i.c === c.c),
              def: c.d,
            })),
            indexes: [...new Set(ix.map((i) => i.k))]
              .filter((k) => k !== "PRIMARY")
              .map((k) => ({
                unique: !Number(ix.find((i) => i.k === k).nonunique),
                columns: ix.filter((i) => i.k === k).map((i) => i.c),
              })),
          });
          // Keep server-wide permissions in the directory. Never copy a tenant's grants.
          if (!sharedRoles && !pending) continue;
        }
        ident(table);
        phase(name + "." + table);
        if (rollbackDdl && !table.startsWith("kysely_")) {
          const [[ddl]] = await db.query("SHOW CREATE TABLE ??", [table]);
          assert(!rollbackDdl.has(table));
          rollbackDdl.set(table, ddl["Create Table"]);
        }
        const cols = columns.filter((c) => c.t === table);
        const result = await copyTable(
          db,
          sqlite,
          name,
          table,
          cols,
          indexes.filter((i) => i.t === table),
          pending,
          verses === "only"
        );
        rows += result.count;
        if (verses === "only") verseDigest = result;
        if (manifest && !table.startsWith("kysely_")) {
          manifest.push({
            module: name,
            name: table,
            scope: pending ? "pending" : sharedTable(name, table) ? "all" : "churchZero",
            columns: cols.map((c) => ({ name: c.c, kind: c.k })),
          });
        }
        count++;
      }
      await db.rollback();
      total += rows;
      tables += count;
      console.log("Verified shared", name, count, "tables", rows, "rows");
    } catch (e) {
      if (name === "reporting" && e.code === "ER_BAD_DB_ERROR") {
        console.log("No separate reporting database");
        continue;
      }
      throw e;
    } finally {
      db?.destroy();
    }
  }
  if (verses === "only") {
    assert(verseDigest && tables === 1, "Missing verse table");
    return { total, tables, verseDigest };
  }
  return { total, tables };
}
