import assert from "node:assert/strict";
import { DatabaseSync, constants as C } from "node:sqlite";
import { upgrade, latest, subDomainConflict } from "../../tools/shared-trial/schema.mjs";
import { directoryReader } from "../../tools/shared-trial/reader.mjs";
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
export function directory(file, { ttl = 15000, log = () => {} } = {}) {
  assert(statSync(file).isFile() && statSync(file).size > 0);
  const db = new DatabaseSync(file);
  assert(db.prepare("PRAGMA user_version").get().user_version > 0);
  db.exec("PRAGMA journal_mode=WAL");
  upgrade(db);
  init(db);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const reader = directoryReader(file);
  let tx,
    expiry,
    queue = [],
    writes = 0,
    changed = false,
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
  const allow = (op, name, fn) => {
    if ([C.SQLITE_SELECT, C.SQLITE_RECURSIVE, C.SQLITE_SAVEPOINT].includes(op)) return C.SQLITE_OK;
    if (op === C.SQLITE_FUNCTION && !["load_extension", "writefile", "readfile"].includes(String(fn).toLowerCase()))
      return C.SQLITE_OK;
    if (
      [C.SQLITE_READ, C.SQLITE_DELETE, C.SQLITE_INSERT, C.SQLITE_UPDATE].includes(op) &&
      !/^(sqlite_|directory|.*_kysely_)/i.test(name)
    )
      return C.SQLITE_OK;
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
        db.setAuthorizer(allow);
        try {
          const stmt = db.prepare(adapted.sql);
          if (stmt.sourceSQL.trim() !== adapted.sql.trim()) return fail("MULTIPLE_STATEMENTS");
          const fields = stmt.columns().map(({ name, type }) => ({ name, type }));
          const params = adapted.params.map(arg);
          if (fields.length) {
            const rows = adapted.finish(stmt.all(...params));
            return { ok: true, fields, rows: wire(rows) };
          }
          const { changes, lastInsertRowid } = stmt.run(...params);
          if (changes) {
            if (tx) changed = true;
            else writes++;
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
