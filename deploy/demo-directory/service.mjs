import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { upgrade, latest, subDomainConflict } from "../../tools/shared-trial/schema.mjs";
import { attachVerseText, directoryReader } from "../../tools/shared-trial/reader.mjs";
import { adaptDirectorySql, withLanguage, currentLanguage } from "../../tools/shared-trial/language.mjs";
import { sqliteSql } from "../../src/shared/infrastructure/demo/sqliteSql.ts";
import { statSync } from "node:fs";
import { arg, gateway } from "./gateway.mjs";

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
        })
  );
}
const modes = new Set(["membership", "attendance", "content", "giving", "messaging", "doing", "commons", "reporting"]);

function openVerseText(db, file, main) {
  const state = statSync(file);
  assert(state.isFile() && state.size > 0, "Missing Bible verse database");
  assert(state.dev !== main.dev || state.ino !== main.ino, "Bible verse database shares the directory file");
  // Main takes precedence for unqualified names. Reject ambiguous layouts
  // before allowing any repository reads or writes.
  assert(
    !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='bibleVerseTexts' COLLATE NOCASE").get(),
    "Bible verse table shadows the attached database"
  );
  attachVerseText(db, file, "rw");
  assert.equal(
    db.prepare("SELECT type FROM pragma_table_list WHERE schema='verses' AND name='bibleVerseTexts'").get()?.type,
    "table",
    "Missing Bible verse table"
  );
  assert(
    !db
      .prepare(
        `SELECT 1 FROM verses.sqlite_schema
    WHERE NOT (tbl_name='bibleVerseTexts' AND type IN ('table','index'))
      AND name NOT IN ('sqlite_stat1','sqlite_stat4')`
      )
      .get(),
    "Unexpected Bible verse schema"
  );
  const columns = db.prepare("PRAGMA verses.table_xinfo(bibleVerseTexts)").all();
  assert.deepEqual(
    columns.map(({ name, hidden }) => (hidden ? null : name)).sort(),
    ["bookKey", "chapterNumber", "content", "id", "newParagraph", "translationKey", "verseKey", "verseNumber"],
    "Unexpected Bible verse columns"
  );
  assert.deepEqual(
    columns.filter(({ pk }) => pk).map(({ name }) => name),
    ["id"],
    "Missing Bible verse primary key"
  );
  const keys = db
    .prepare("SELECT name FROM pragma_index_list('bibleVerseTexts','verses') WHERE \"unique\" AND NOT partial")
    .all();
  const indexColumns = db.prepare("SELECT name FROM pragma_index_info(?,'verses') ORDER BY seqno");
  assert(
    keys.some(({ name }) => {
      const key = indexColumns.all(name);
      return key.length === 2 && key[0].name === "translationKey" && key[1].name === "verseKey";
    }),
    "Missing Bible verse lookup index"
  );
  assert.equal(db.prepare("PRAGMA verses.journal_mode=WAL").get().journal_mode, "wal");
  db.exec("PRAGMA verses.synchronous=FULL");
  // The seed and backup verify integrity independently. Run one quick check
  // here, before the API is ready, with no additional scan per reader.
  assert.equal(
    db.prepare("PRAGMA verses.quick_check(1)").get().quick_check,
    "ok",
    "Bible verse database quick check failed"
  );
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
  return gateway(db, {
    modes,
    version: latest,
    ttl,
    log,
    multiFile: verses !== undefined,
    duplicateMessage: subDomainConflict,
    context: withLanguage,
    close: () => reader.close(),
    adapt(sql, args, session) {
      const raw = sqliteSql(sql)
        .replace(/for update\s*$/i, "")
        .replace(/collate ascii_general_ci/gi, "collate nocase")
        .replace(/collate utf8mb4_bin/gi, "collate binary");
      const adapted = adaptDirectorySql(raw, args);
      if (!session && adapted.sql.includes("shared_directory_like(")) {
        return { read: () => reader.query(raw, args.map(arg), currentLanguage()) };
      }
      return adapted;
    },
  });
}
