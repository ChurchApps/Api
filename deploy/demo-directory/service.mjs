import assert from "node:assert/strict";
import { DatabaseSync, constants as C } from "node:sqlite";
import { upgrade, latest, subDomainConflict } from "../../tools/shared-trial/schema.mjs";
import { attachVerseText, directoryReader } from "../../tools/shared-trial/reader.mjs";
import { adaptDirectorySql, withLanguage, currentLanguage } from "../../tools/shared-trial/language.mjs";
import { sqliteSql } from "../../src/shared/infrastructure/demo/sqliteSql.ts";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";

function init(db) {
  db.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("curdate", () => new Date().toISOString().slice(0, 10));
  db.function("utc_timestamp", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("if", (cond, a, b) => (cond ? a : b));
  db.function("char_length", (x) => (x == null ? null : Array.from(String(x)).length));
  for (const [f, i, n] of [
    ["year", 0, 4],
    ["month", 5, 7],
    ["day", 8, 10],
  ])
    db.function(f, (x) => (x == null ? null : Number(String(x).slice(i, n))));
  db.function("find_in_set", (a, b) => String(b).split(",").indexOf(String(a)) + 1);
  db.function("date_format", (v, fmt) =>
    !v
      ? null
      : String(fmt).replace(/%([YmdHis])/g, (_, k) => {
          const i = [0, 5, 8, 11, 14, 17]["YmdHis".indexOf(k)];
          return String(v).slice(i, i + (i === 0 ? 4 : 2));
        }),
  );
}
const fail = (code) => ({ ok: false, code });
const wire = (rows) =>
  rows.map((row) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toJSON() : v])),
  );
const arg = (v) => (v?.type === "Buffer" && Array.isArray(v.data) ? Buffer.from(v.data) : v);
const modes = new Set(["membership", "attendance", "content", "giving", "messaging", "doing", "commons", "reporting"]);

function openVerseText(db, file, main) {
  const state = statSync(file);
  assert(state.isFile() && state.size > 0, "Missing Bible verse database");
  assert(state.dev !== main.dev || state.ino !== main.ino, "Bible verse database shares the directory file");
  // Main takes precedence for unqualified names. Reject ambiguous layouts
  // before allowing any repository reads or writes.
  assert(!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='bibleVerseTexts' COLLATE NOCASE").get(),
    "Bible verse table shadows the attached database");
  attachVerseText(db, file, "rw");
  assert.equal(db.prepare("SELECT type FROM pragma_table_list WHERE schema='verses' AND name='bibleVerseTexts'").get()?.type,
    "table", "Missing Bible verse table");
  assert(!db.prepare(`SELECT 1 FROM verses.sqlite_schema
    WHERE NOT (tbl_name='bibleVerseTexts' AND type IN ('table','index'))
      AND name NOT IN ('sqlite_stat1','sqlite_stat4')`).get(), "Unexpected Bible verse schema");
  const columns = db.prepare("PRAGMA verses.table_xinfo(bibleVerseTexts)").all();
  assert.deepEqual(columns.map(({ name, hidden }) => hidden ? null : name).sort(), [
    "bookKey", "chapterNumber", "content", "id", "newParagraph", "translationKey", "verseKey", "verseNumber",
  ], "Unexpected Bible verse columns");
  assert.deepEqual(columns.filter(({ pk }) => pk).map(({ name }) => name), ["id"], "Missing Bible verse primary key");
  const keys = db.prepare("SELECT name FROM pragma_index_list('bibleVerseTexts','verses') WHERE \"unique\" AND NOT partial").all();
  const indexColumns = db.prepare("SELECT name FROM pragma_index_info(?,'verses') ORDER BY seqno");
  assert(keys.some(({ name }) => {
    const key = indexColumns.all(name);
    return key.length === 2 && key[0].name === "translationKey" && key[1].name === "verseKey";
  }), "Missing Bible verse lookup index");
  assert.equal(db.prepare("PRAGMA verses.journal_mode=WAL").get().journal_mode, "wal");
  db.exec("PRAGMA verses.synchronous=FULL");
  // The seed and backup verify integrity independently. Run one quick check
  // here, before the API is ready, with no additional scan per reader.
  assert.equal(db.prepare("PRAGMA verses.quick_check(1)").get().quick_check, "ok", "Bible verse database quick check failed");
}

export function directory(file, { ttl = 15000, log = () => {}, verses } = {}) {
  const main = statSync(file);
  assert(main.isFile() && main.size > 0);
  const db = new DatabaseSync(file);
  let reader;
  try {
    assert(db.prepare("PRAGMA user_version").get().user_version > 0);
    db.exec("PRAGMA journal_mode=WAL");
    upgrade(db);
    init(db);
    if (verses !== undefined) openVerseText(db, verses, main);
    else assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    reader = directoryReader(file, verses);
  } catch (error) {
    db.close();
    throw error;
  }
  let tx,
    expiry,
    queue = [],
    writes = 0,
    changed = false,
    transactionDatabase,
    statementDatabase,
    closed = false;
  function finish(commit) {
    clearTimeout(expiry);
    try {
      db.exec(commit ? "COMMIT" : "ROLLBACK");
      if (commit && changed) writes++;
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      tx = null;
      changed = false;
      transactionDatabase = undefined;
      const waiters = queue;
      queue = [];
      for (const item of waiters) item();
    }
  }
  function deferred() {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        queue = queue.filter((x) => x !== wake);
        resolve(false);
      }, 4000);
      queue.push(wake);
    });
  }
  const allow = (op, name, fn, schema) => {
    if ([C.SQLITE_SELECT, C.SQLITE_RECURSIVE, C.SQLITE_SAVEPOINT].includes(op)) return C.SQLITE_OK;
    if (op === C.SQLITE_FUNCTION && !["load_extension", "writefile", "readfile"].includes(String(fn).toLowerCase()))
      return C.SQLITE_OK;
    if (
      [C.SQLITE_READ, C.SQLITE_DELETE, C.SQLITE_INSERT, C.SQLITE_UPDATE].includes(op) &&
      !/^(sqlite_|directory|.*_kysely_)/i.test(name)
    ) {
      if (verses !== undefined && op !== C.SQLITE_READ) {
        // A WAL commit is atomic within each file. Prevent a transaction or
        // statement from writing both files so a crash cannot split a commit.
        if ((transactionDatabase && transactionDatabase !== schema) || (statementDatabase && statementDatabase !== schema))
          return C.SQLITE_DENY;
        statementDatabase = schema;
      }
      return C.SQLITE_OK;
    }
    if (op === C.SQLITE_READ && name === "directoryLayouts") return C.SQLITE_OK;
    return C.SQLITE_DENY;
  };
  async function execute(input) {
    const { op, session, module, sql, args, locale } = input;
    if (closed) return fail("CLOSED");
    if (op === "health") return { ok: true, version: latest, writes, active: !!tx };
    if (!modes.has(module)) return fail("INVALID_MODULE");
    if (session !== undefined && !/^[0-9a-f-]{36}$/i.test(session)) return fail("INVALID_SESSION");
    if (op !== "query" && !session) return fail("MISSING_SESSION");
    if (session && op !== "begin" && tx !== session) return fail("TRANSACTION_EXPIRED");
    while (tx && tx !== session) {
      if (queue.length >= 128 || !(await deferred())) return fail("SQLITE_BUSY");
    }
    if (closed) return fail("CLOSED");
    try {
      if (op === "begin") {
        if (tx) return fail("ALREADY_ACTIVE");
        db.exec("BEGIN IMMEDIATE");
        tx = session;
        expiry = setTimeout(() => finish(false), ttl);
        return { ok: true };
      }
      if (op === "commit" || op === "rollback") {
        finish(op === "commit");
        return { ok: true };
      }
      if (op !== "query" || !Array.isArray(args) || typeof sql !== "string" || sql.length > 500000)
        return fail("INVALID_QUERY");
      if (
        !/^\s*(?:select|update|insert|delete|with|replace|savepoint|release savepoint|rollback to savepoint)\b/i.test(
          sql,
        ) ||
        (!session && /^(?:\s*(?:savepoint|release|rollback))\b/i.test(sql))
      )
        return fail("UNSUPPORTED_SQL");
      if (/for update\s*$/i.test(sql) && !session) return fail("MISSING_TRANSACTION");
      const raw = sqliteSql(sql)
        .replace(/for update\s*$/i, "")
        .replace(/collate ascii_general_ci/gi, "collate nocase")
        .replace(/collate utf8mb4_bin/gi, "collate binary");
      const reply = await withLanguage(locale, () => {
        const adapted = adaptDirectorySql(raw, args);
        if (!session && adapted.sql.includes("shared_directory_like(")) {
          return reader
            .query(raw, args.map(arg), currentLanguage())
            .then(({ rows, fields }) => ({ ok: true, rows: wire(rows), fields }));
        }
        statementDatabase = undefined;
        db.setAuthorizer(allow);
        try {
          const stmt = db.prepare(adapted.sql);
          if (stmt.sourceSQL.trim() !== adapted.sql.trim()) return fail("MULTIPLE_STATEMENTS");
          const fields = stmt.columns().map(({ name, type }) => ({ name, type }));
          const params = adapted.params.map(arg);
          if (fields.length) {
            const rows = adapted.finish(stmt.all(...params));
            if (statementDatabase && rows.length) {
              if (tx) {
                changed = true;
                transactionDatabase = statementDatabase;
              } else writes++;
            }
            return { ok: true, fields, rows: wire(rows) };
          }
          const { changes, lastInsertRowid } = stmt.run(...params);
          if (changes) {
            if (tx) {
              changed = true;
              transactionDatabase = statementDatabase;
            } else writes++;
          }
          return { ok: true, changes, lastInsertRowid };
        } finally {
          db.setAuthorizer(null);
        }
      });
      return reply;
    } catch (error) {
      const duplicate = [1555, 2067].includes(error.errcode) || (error.errcode === 1811 && error.message === subDomainConflict);
      const code = duplicate
        ? "ER_DUP_ENTRY"
        : error.errcode === 5
          ? "SQLITE_BUSY"
          : "DIRECTORY_ERROR";
      log({
        module,
        op,
        code,
        errno: error.errcode,
        statement: createHash("sha256")
          .update(sql || op)
          .digest("hex")
          .slice(0, 12),
      });
      return fail(code);
    }
  }
  return {
    execute,
    db,
    get writes() {
      return writes;
    },
    async close() {
      closed = true;
      if (tx) finish(false);
      await reader.close();
      db.close();
    },
  };
}
