// One connection and transaction queue per file. Profiles own schema, SQL
// adaptation and optional read replicas. Neither file nor profile comes from the wire.
import { constants as C } from "node:sqlite";
import { createHash } from "node:crypto";
const fail = (code) => ({ ok: false, code });
const wire = (rows) =>
  rows.map((row) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toJSON() : v]))
  );
export const arg = (v) => (v?.type === "Buffer" && Array.isArray(v.data) ? Buffer.from(v.data) : v);

export function gateway(
  db,
  {
    modes,
    version,
    ttl = 15000,
    log = () => {},
    multiFile = false,
    duplicateMessage,
    permitted = (_name, _op) => true,
    adapt = (sql, params) => ({ sql, params, finish: (rows) => rows }),
    context = (_locale, fn) => fn(),
    close = async () => {},
  }
) {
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
      permitted(name, op) &&
      !/^(sqlite_|directory|.*_kysely_)/i.test(name)
    ) {
      if (multiFile && op !== C.SQLITE_READ) {
        // A WAL commit is atomic within each file. Prevent a transaction or
        // statement from writing both files so a crash cannot split a commit.
        if (
          (transactionDatabase && transactionDatabase !== schema) ||
          (statementDatabase && statementDatabase !== schema)
        )
          return C.SQLITE_DENY;
      }
      if (op !== C.SQLITE_READ) statementDatabase = schema;
      return C.SQLITE_OK;
    }
    if (op === C.SQLITE_READ && name === "directoryLayouts" && permitted(name, op)) return C.SQLITE_OK;
    return C.SQLITE_DENY;
  };
  async function execute(input) {
    const { op, session, module, sql, args, locale } = input;
    if (closed) return fail("CLOSED");
    if (op === "health") return { ok: true, version, writes, active: !!tx };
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
          sql
        ) ||
        (!session && /^(?:\s*(?:savepoint|release|rollback))\b/i.test(sql))
      )
        return fail("UNSUPPORTED_SQL");
      if (/for update\s*$/i.test(sql) && !session) return fail("MISSING_TRANSACTION");
      const reply = await context(locale, () => {
        const adapted = adapt(sql, args, session);
        if (adapted.read) return adapted.read().then(({ rows, fields }) => ({ ok: true, rows: wire(rows), fields }));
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
      const duplicate =
        [1555, 2067].includes(error.errcode) ||
        (error.errcode === 1811 && duplicateMessage && error.message === duplicateMessage);
      const code = duplicate ? "ER_DUP_ENTRY" : error.errcode === 5 ? "SQLITE_BUSY" : "DIRECTORY_ERROR";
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
      await close();
      db.close();
    },
  };
}
