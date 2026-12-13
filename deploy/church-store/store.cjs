// Runs only on the private demo instance, with no AWS or MySQL credentials.
const { DatabaseSync, constants: C } = require("node:sqlite");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const root = process.env.STORE_DIR || "/var/lib/church-store";
const idPattern = /^[a-zA-Z0-9_-]{11}$/;
const quote = (name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error("Identifier rejected");
  return '"' + name + '"';
};
const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const duplicate = /^(campuses|settings|playlists)$/i;
const physical = (module, table) => (duplicate.test(table) ? module + "_" + table : table);
const key = (module, table) => physical(module, table).toLowerCase();

function column(c, church) {
  const type = /^(bigint|int|tinyint|bit)$/.test(c.kind)
    ? "INTEGER"
    : /^(decimal|float|double)$/.test(c.kind)
      ? "REAL"
      : "TEXT COLLATE NOCASE";
  let result = quote(c.name) + " " + type;
  if (c.pk) result += " PRIMARY KEY";
  if (c.required || c.pk || c.name === "churchId") result += " NOT NULL";
  if (c.name === "churchId") result += " CHECK (churchId COLLATE BINARY = " + literal(church) + ")";
  if (c.def != null) {
    if (c.def === "CURRENT_TIMESTAMP") result += " DEFAULT CURRENT_TIMESTAMP";
    else result += " DEFAULT " + literal(String(c.def).replace(/^b'([01])'$/, "$1"));
  }
  return result;
}

function createTables(db, church, layout) {
  for (const t of layout) {
    if (!t.columns.some((c) => c.name === "churchId")) throw Error("Missing church column");
    const name = physical(t.module, t.name);
    db.exec("CREATE TABLE " + quote(name) + " (" + t.columns.map((c) => column(c, church)).join(",") + ")");
    for (const [i, idx] of t.indexes.entries()) {
      db.exec(
        "CREATE " +
          (idx.unique ? "UNIQUE " : "") +
          "INDEX " +
          quote(name + "_idx" + i) +
          " ON " +
          quote(name) +
          " (" +
          idx.columns.map(quote).join(",") +
          ")",
      );
    }
  }
}

function provision(target, church, layout) {
  if (!Array.isArray(layout) || !layout.length) throw Error("Missing schema");
  const temp = target + "." + randomUUID();
  const db = new DatabaseSync(temp);
  try {
    db.exec("BEGIN; CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?, ?)").run(church, JSON.stringify(layout));
    createTables(db, church, layout);
    db.exec("COMMIT");
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw Error("Database check failed");
    // An existing file is never replaced, even for a retried registration.
    fs.linkSync(temp, target);
  } finally {
    db.close();
    fs.unlinkSync(temp);
  }
}

function open(target, church) {
  if (!fs.lstatSync(target).isFile()) throw Error("Missing database");
  const db = new DatabaseSync(target, { enableDoubleQuotedStringLiterals: false });
  try {
    const meta = db.prepare("SELECT * FROM manifest").get();
    if (meta.church !== church) throw Error("Church mismatch");
    const tables = new Map(JSON.parse(meta.layout).map((t) => [key(t.module, t.name), t]));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1200;");
    db.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
    db.function("curdate", () => new Date().toISOString().slice(0, 10));
    db.function("utc_timestamp", () => new Date().toISOString().slice(0, 19).replace("T", " "));
    db.function("if", (cond, a, b) => (cond ? a : b));
    db.function("char_length", (x) => (x == null ? null : String(x).length));
    db.function("year", (x) => (x == null ? null : Number(String(x).slice(0, 4))));
    db.function("month", (x) => (x == null ? null : Number(String(x).slice(5, 7))));
    db.function("day", (x) => (x == null ? null : Number(String(x).slice(8, 10))));
    db.function("find_in_set", (needle, haystack) => String(haystack).split(",").indexOf(String(needle)) + 1);
    db.function("date_format", (input, fmt) => {
      if (!input) return null;
      const s = String(input);
      const parts = {
        Y: s.slice(0, 4),
        m: s.slice(5, 7),
        d: s.slice(8, 10),
        H: s.slice(11, 13),
        i: s.slice(14, 16),
        s: s.slice(17, 19),
      };
      return fmt.replace(/%([YmdHis])/g, (_, k) => parts[k]);
    });
    const authorize = (op, table, fn) => {
      if (op === C.SQLITE_SELECT || op === C.SQLITE_RECURSIVE) return C.SQLITE_OK;
      if (op === C.SQLITE_FUNCTION && !["load_extension", "writefile", "readfile"].includes(String(fn).toLowerCase()))
        return C.SQLITE_OK;
      if (
        [C.SQLITE_READ, C.SQLITE_INSERT, C.SQLITE_UPDATE, C.SQLITE_DELETE].includes(op) &&
        tables.has(String(table).toLowerCase())
      )
        return C.SQLITE_OK;
      return C.SQLITE_DENY;
    };
    db.setAuthorizer(authorize);
    return { db, tables, authorize };
  } catch (err) {
    db.close();
    throw err;
  }
}

const cached = new Map();
const transactions = new Map();
function endTransaction(id, commit) {
  const entry = transactions.get(id);
  clearTimeout(entry.expiry);
  transactions.delete(id);
  try {
    entry.db.setAuthorizer(null);
    entry.db.exec(commit ? "COMMIT" : "ROLLBACK");
  } finally {
    entry.db.close();
  }
}
function execute(input) {
  const { church, module, op } = input;
  if (op === "health") {
    fs.accessSync(root, fs.constants.W_OK);
    return { ok: true, version: 1, engine: "sqlite", boot: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
  }
  if (!idPattern.test(church) || typeof church !== "string") throw Error("Invalid church");
  const target = path.join(root, church + ".sqlite");
  if (op === "create") {
    provision(target, church, input.layout);
    return { ok: true, church };
  }
  if (op === "begin") {
    const entry = open(target, church);
    const id = randomUUID();
    try {
      entry.db.setAuthorizer(null);
      entry.db.exec("BEGIN IMMEDIATE");
      entry.db.setAuthorizer(entry.authorize);
      entry.church = church;
      entry.expiry = setTimeout(() => endTransaction(id, false), 20000).unref();
      transactions.set(id, entry);
      return { ok: true, church, id };
    } catch (err) {
      entry.db.close();
      throw err;
    }
  }
  if (input.tx) {
    const entry = transactions.get(input.tx);
    if (!entry || entry.church !== church) throw Error("Invalid transaction");
    if (op === "commit" || op === "rollback") {
      endTransaction(input.tx, op === "commit");
      return { ok: true, church };
    }
  }
  if (op !== "query" || !/^(membership|attendance|content|doing|giving|messaging)$/.test(module))
    throw Error("Invalid operation");
  let entry = cached.get(church);
  if (entry) cached.delete(church);
  else entry = open(target, church);
  cached.set(church, entry);
  if (cached.size > 32) {
    const first = cached.keys().next().value;
    cached.get(first).db.close();
    cached.delete(first);
  }
  const { db, tables } = input.tx ? transactions.get(input.tx) : entry;
  // Only these table names collide among the six module schemas.
  const sql = input.sql.replace(
    /(\b(?:from|join|into|update)\s+)(`?)(settings|campuses|playlists)\2(?=\s|$|[(),])/gi,
    (_, prefix, tick, table) => prefix + quote(physical(module, table)),
  );
  const stmt = db.prepare(sql);
  const fields = stmt.columns();
  if (!fields.length) {
    const { changes } = stmt.run(...input.args);
    return { ok: true, church, changes, rows: [] };
  }
  const types = {};
  for (const f of fields) {
    const kind = tables.get(f.table?.toLowerCase())?.columns.find((c) => c.name === f.column)?.kind;
    if (kind) types[f.name] = kind;
  }
  return { ok: true, church, rows: stmt.all(...input.args), types };
}

if (require.main === module) {
  process.umask(0o077);
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method !== "POST" || req.url !== "/v1") return res.writeHead(404).end();
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 5000000) throw Error("Too large");
        chunks.push(chunk);
      }
      res.end(JSON.stringify(execute(JSON.parse(Buffer.concat(chunks).toString()))));
    } catch (e) {
      const duplicate = e.errcode === 1555 || e.errcode === 2067;
      res.end(JSON.stringify({ ok: false, code: duplicate ? "ER_DUP_ENTRY" : "SQLITE_ERROR" }));
    }
  });
  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "0.0.0.0");
}
module.exports = { execute, createTables };
