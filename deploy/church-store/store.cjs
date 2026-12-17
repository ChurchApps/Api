// Runs locally or on a private worker, with an optional write-only S3 role.
const { DatabaseSync, constants: C } = require("node:sqlite");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const {
  beginNewChurch,
  configuredLayout,
  createTables,
  currentManifest,
  idPattern,
  initializeSchema,
  schemaMigrations,
  targetSteps,
  indexPhase,
  key,
  lockStore,
  migrate,
  physical,
  physicalVersionForSteps,
  releasedLayout,
  planUpgrade,
  quote,
  readManifest,
  restoreInBackground,
  scheduleBackups,
  snapshot,
  verify,
} = require("./lifecycle.cjs");
const root = process.env.STORE_DIR || "/var/lib/church-store";
const backups = process.env.STORE_BACKUPS || path.join(root, "backups");
const desired = configuredLayout(process.env.STORE_LAYOUT);
const serializedLayout = JSON.stringify(desired);
const cold = !process.env.STORE_SINGLE_PILOT && fs.existsSync(path.join(__dirname, "archive.cjs"))
  ? require("./archive.cjs").coldStorage(root, backups, desired) : null;
const pilot = process.env.STORE_SINGLE_PILOT;
const canonicalCreate = process.env.STORE_CANONICAL_CREATE === "true";
if (canonicalCreate && (!desired || pilot)) throw Error("Dedicated registration worker requires a local layout");
const demoV1 = process.env.STORE_BACKUP_STAGE === "demo" && !canonicalCreate && !pilot;
const ironwood = pilot === "Hchi650pfrH" ? require("./ironwood.cjs").create(root, backups, desired) : null;
const ironOperations = new Set(["ironImport", "ironBackup", "ironFreeze"]);
const writeWaitMs = duration("STORE_WRITE_WAIT_MS", 5000);
const transactionMs = duration("STORE_TRANSACTION_MS", 20000);

function duration(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2 ** 31 - 1) throw Error("Invalid " + name);
  return value;
}

const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\t-\r \ufeff]+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[:@$][\w$\u0080-\uffff]+|[a-z_$\u0080-\uffff][\w$\u0080-\uffff]*|[^]/gi;
const sourceEnd = new Set("where group having order limit union intersect except returning values set".split(" "));
const afterSource = new Set([
  ...sourceEnd,
  ..."join on using inner cross left right full outer natural indexed not".split(" "),
]);
const selects = new Set(["select", "with", "values"]);
const sqliteName = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function rewriteTables(sql, names) {
  if (!names?.size) return sql;
  const tokens = [];
  const parens = [];
  for (const { 0: text, index } of sql.matchAll(sqlToken)) {
    if (/^(?:[\t-\r \ufeff]|--|\/\*)/.test(text)) continue;
    const token = { text, index };
    if (/^[a-z_$\u0080-\uffff]/i.test(text)) token.word = token.name = sqliteName(text);
    else if (text.length >= 2 && /^["'`\[]/.test(text)) {
      const delimiter = text[0];
      token.name = sqliteName(text.slice(1, -1).replaceAll(delimiter + delimiter, delimiter));
      token.string = delimiter === "'";
    }
    if (text === "(") parens.push(token);
    if (text === ")" && parens.length) parens.pop().close = tokens.length;
    tokens.push(token);
  }

  const edits = [];
  const word = (i) => tokens[i]?.word;
  const at = (i, text) => tokens[i]?.text === text;
  const windowClause = (i) => word(i) === "window" && tokens[i + 1]?.name && word(i + 2) === "as";
  function tableAt(i, ctes, source) {
    const qualified = at(i + 1, ".");
    const schema = qualified ? tokens[i].name : null;
    if (qualified) i += 2;
    const logical = tokens[i]?.name;
    const physical = names.get(logical);
    const aliasAt = i + 1;
    let next = aliasAt;
    if (word(aliasAt) === "as") next += 2;
    else if (source && tokens[aliasAt]?.name && !afterSource.has(word(aliasAt)) && !windowClause(aliasAt)) next++;
    if (
      !physical ||
      (qualified && schema !== "main") ||
      (source && (at(aliasAt, "(") || (!qualified && ctes.has(logical))))
    )
      return { next };

    // Keep the implicit logical qualifier for callers such as SELECT people.id.
    // Explicit main qualification also prevents a CTE shadowing a physical name.
    const as = next === aliasAt ? " AS " + quote(logical) : "";
    edits.push([i, (qualified ? "" : "main.") + quote(physical) + as]);
    return { next, logical, physical };
  }

  function scan(start, end, ctes, fromList = false, returning) {
    if (word(start) === "explain") start += word(start + 1) === "query" ? 3 : 1;
    if (word(start) === "with") {
      ctes = new Set(ctes);
      const bodies = [];
      start += word(start + 1) === "recursive" ? 2 : 1;
      while (tokens[start]?.name && start < end) {
        const name = tokens[start++].name;
        if (at(start, "(")) start = tokens[start].close + 1;
        if (word(start++) !== "as") break;
        if (word(start) === "not") start++;
        if (word(start) === "materialized") start++;
        const close = tokens[start]?.close;
        if (close === undefined) break;
        ctes.add(name);
        bodies.push([start + 1, close]);
        start = close + 1;
        if (!at(start, ",")) break;
        start++;
      }
      for (const [first, last] of bodies) scan(first, last, ctes);
    }

    let write;
    const command = word(start);
    if (["update", "insert", "replace", "delete"].includes(command)) {
      let target = start + (word(start + 1) === "or" ? 3 : 1);
      if (command !== "update") target++;
      write = tableAt(target, ctes, false);
      start = write.next;
    }

    let source = fromList;
    for (let i = start; i < end && !at(i, ";"); i++) {
      const token = tokens[i];
      if (token.close !== undefined) {
        const statement = selects.has(word(i + 1));
        scan(i + 1, token.close, ctes, source && !statement, statement ? undefined : returning);
        i = token.close;
        source = false;
      } else if (source) {
        i = tableAt(i, ctes, true).next - 1;
        source = false;
      } else if ((token.word === "from" && word(i - 1) !== "distinct") || token.word === "join") {
        fromList = source = true;
      } else if (fromList && token.text === ",") {
        source = true;
      } else if (sourceEnd.has(token.word) || windowClause(i)) {
        fromList = false;
        if (token.word === "returning" && write?.logical) returning = write;
      } else if (returning && !token.string && token.name === returning.logical && at(i + 1, ".")) {
        // SQLite resolves RETURNING against the base write table, even with AS.
        edits.push([i, quote(returning.physical)]);
      }
    }
  }

  scan(0, tokens.length, new Set());
  let offset = 0;
  const parts = [];
  for (const [i, replacement] of edits) {
    const token = tokens[i];
    parts.push(sql.slice(offset, token.index), replacement);
    offset = token.index + token.text.length;
  }
  return parts.join("") + sql.slice(offset);
}

function provision(target, church, layout) {
  if (layout !== desired) layout = releasedLayout(layout);
  if (desired) {
    // Older Lambdas can still provision churches without the ownership tables.
    const change = planUpgrade(church, layout, desired);
    const added = new Set(change?.additions.map((t) => t.module + "." + t.name.toLowerCase()));
    if (
      change &&
      (change.alterations.length ||
        added.size !== 9 ||
        !"roles rolemembers rolepermissions memberpermissions apikeys domains sites webhookdeliveries webhooks"
          .split(" ")
          .every((name) => added.has("membership." + name)))
    )
      throw Error("Provisioning layout differs from the configured schema");
    layout = desired;
  }
  const temp = target + "." + randomUUID();
  const db = new DatabaseSync(temp);
  try {
    beginNewChurch(db);
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?, ?)").run(church, JSON.stringify(layout));
    const steps = targetSteps(0, church);
    createTables(db, church, layout, physicalVersionForSteps(steps));
    initializeSchema(db, steps);
    verify(db, church);
    db.exec("COMMIT");
    // An existing file is never replaced, even for a retried registration.
    fs.linkSync(temp, target);
    return steps.length;
  } finally {
    db.close();
    fs.unlinkSync(temp);
  }
}

function open(target, church) {
  if (!fs.lstatSync(target).isFile()) throw Error("Missing database");
  const db = new DatabaseSync(target, { enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return configure(db, readManifest(db, church));
  } catch (err) {
    db.close();
    throw err;
  }
}

function configure(db, { layout, version, legacy, physicalVersion }, archived = false) {
  // A valid v2 index layout stays readable across ordinary opens and restores.
  if (!(demoV1 && schemaMigrations.length <= 3 && physicalVersion === 1) && (legacy || !(archived && version === 2) && version !== targetSteps(physicalVersion).length))
    throw Error("Pending church schema migrations");
  const tables = new Map(layout.map((t) => [key(t.module, t.name, physicalVersion), t]));
  const logicalNames = new Map();
  for (const { module, name } of layout) {
    if (!logicalNames.has(module)) logicalNames.set(module, new Map());
    logicalNames.get(module).set(name.toLowerCase(), physical(module, name, physicalVersion));
  }
  db.exec("PRAGMA synchronous=FULL;");
  db.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("curdate", () => new Date().toISOString().slice(0, 10));
  db.function("utc_timestamp", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("if", (cond, a, b) => (cond ? a : b));
  db.function("char_length", (x) => (x == null ? null : String(x).length));
  db.function("year", (x) => (x == null ? null : Number(String(x).slice(0, 4))));
  db.function("month", (x) => (x == null ? null : Number(String(x).slice(5, 7))));
  db.function("day", (x) => (x == null ? null : Number(String(x).slice(8, 10))));
  db.function("find_in_set", (needle, haystack) => String(haystack).split(",").indexOf(String(needle)) + 1);
  db.function("has_tag", (tags, tag) => {
    if (!tags || !tag) return 0;
    const key = String(tag).trim().toLowerCase();
    return Number(
      String(tags)
        .split(",")
        .some((item) => item.trim().toLowerCase() === key),
    );
  });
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
  let writes = false;
  let activeModule;
  const authorize = (op, table, fn) => {
    if (op === C.SQLITE_SELECT || op === C.SQLITE_RECURSIVE) return C.SQLITE_OK;
    if (op === C.SQLITE_FUNCTION && !["load_extension", "writefile", "readfile"].includes(String(fn).toLowerCase()))
      return C.SQLITE_OK;
    if (
      [C.SQLITE_READ, C.SQLITE_INSERT, C.SQLITE_UPDATE, C.SQLITE_DELETE].includes(op) &&
      tables.get(String(table).toLowerCase())?.module === activeModule &&
      activeModule
    ) {
      writes ||= op !== C.SQLITE_READ;
      return C.SQLITE_OK;
    }
    return C.SQLITE_DENY;
  };
  db.setAuthorizer(authorize);
  const prepare = (sql, module) => {
    activeModule = module;
    writes = false;
    const stmt = db.prepare(rewriteTables(sql, logicalNames.get(module)));
    return { stmt, writes };
  };
  return { db, tables, authorize, prepare, pendingIndexes: !archived && physicalVersion >= 2 && physicalVersion < physicalVersionForSteps(schemaMigrations) };
}

const cached = new Map();
const transactions = new Map();
const migrations = new Map();
const writers = new Map();
const requests = new Map();
const paused = new Set();
// A completed rollback must survive a process or host restart. Load the
// markers before accepting traffic or scheduling another snapshot.
const drillId = /^DRL[A-Za-z0-9_-]{8}$/;
if (fs.existsSync(root)) {
  for (const name of fs.readdirSync(root)) {
    if (name.endsWith(".frozen") && drillId.test(name.slice(0, -7))) paused.add(name.slice(0, -7));
  }
}
function persistFreeze(church, receipt) {
  const target = path.join(root, church + ".frozen");
  const temp = target + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(receipt), { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(temp, target);
  const fd = fs.openSync(root, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
const drillFixtures = new Set();
const inProgress = new Set();
let maintenanceLock;
let automatic;

function evict(church) {
  const entry = cached.get(church);
  if (!entry) return;
  entry.db.close();
  cached.delete(church);
}

function eligible(church) {
  if (paused.has(church) || requests.has(church) || writers.has(church) || migrations.has(church) || inProgress.has(church))
    return false;
  if (canonicalCreate && /^(Hchi650pfrH|2ZSd14aDYE4)$/i.test(church)) return false;
  if (ironwood) {
    if (ironwood.skipBackup(church)) return false;
    ironwood.assertAvailable();
  }
  return !fs.existsSync(path.join(root, church + ".frozen")) && !cold?.frozen(church);
}

function claimWrite(church) {
  let queue = writers.get(church);
  if (!queue) {
    queue = {
      pending: [],
      release() {
        const next = queue.pending.shift();
        if (next) {
          clearTimeout(next.timer);
          next.resolve(queue.release);
        } else {
          writers.delete(church);
        }
      },
    };
    writers.set(church, queue);
    return Promise.resolve(queue.release);
  }
  if (queue.pending.length >= 64) throw Error("Church write queue is full");
  return new Promise((resolve, reject) => {
    const next = {
      resolve,
      timer: setTimeout(() => {
        queue.pending.splice(queue.pending.indexOf(next), 1);
        reject(Error("Church write queue timed out"));
      }, writeWaitMs).unref(),
    };
    queue.pending.push(next);
  });
}

// The startup backup can already be reading a freshly restored, rollback-journal
// file. Only retry activation of WAL, never a migration, transaction or user SQL.
async function prepareFile(target, church) {
  if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) throw Error("Missing database");
  const deadline = performance.now() + 2000;
  const db = new DatabaseSync(target, { enableDoubleQuotedStringLiterals: false });
  let retained = false;
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") {
      readManifest(db, church);
      while (true) {
        try {
          if (db.prepare("PRAGMA journal_mode=WAL").get().journal_mode !== "wal") throw Error("WAL unavailable");
          break;
        } catch (error) {
          if (error.errcode !== 5 || performance.now() >= deadline) throw error;
          await delay(25);
        }
      }
    }
    // Reuse the verified handle. Pending migrations still use the normal
    // exclusive lock and backup path after closing this read transaction.
    if (desired) {
      db.exec("BEGIN");
      const meta = currentManifest(db, church, desired, serializedLayout);
      db.exec("COMMIT");
      if (meta) {
        cachedConnection(target, church, configure(db, meta));
        retained = true;
        return;
      }
    }
    // Existing demo files keep their original table names and version.
    if (demoV1 && schemaMigrations.length <= 3 && readManifest(db, church).physicalVersion === 1) {
      verify(db, church);
      return;
    }
  } finally {
    if (!retained) db.close();
  }
  if (automatic) await automatic.required(church);
  else await migrate(target, church, desired, backups);
}

async function ensureCurrent(target, church) {
  if (cached.has(church)) return;
  if (!migrations.has(church)) {
    const pending = prepareFile(target, church).catch((err) => {
      if (err.message !== "Missing database" && err.message !== "Required schema upgrade failed")
        console.error("Church schema verification or upgrade failed");
      throw err;
    });
    migrations.set(
      church,
      pending.finally(() => migrations.delete(church)),
    );
  }
  await migrations.get(church);
}

function endTransaction(id, commit) {
  const entry = transactions.get(id);
  clearTimeout(entry.expiry);
  transactions.delete(id);
  try {
    entry.db.setAuthorizer(null);
    entry.db.exec(commit ? "COMMIT" : "ROLLBACK");
  } finally {
    try {
      entry.db.close();
    } finally {
      entry.release();
    }
  }
}

function cachedConnection(target, church, prepared) {
  let entry = cached.get(church);
  if (entry) cached.delete(church);
  else entry = prepared ?? open(target, church);
  cached.set(church, entry);
  if (cached.size > 32) {
    const first = cached.keys().next().value;
    cached.get(first).db.close();
    cached.delete(first);
  }
  return entry;
}

function runQuery(church, stmt, args, tables) {
  const fields = stmt.columns();
  if (!fields.length) {
    const { changes } = stmt.run(...args);
    return { ok: true, church, changes, rows: [] };
  }
  const types = {};
  for (const f of fields) {
    const kind = tables.get(f.table?.toLowerCase())?.columns.find((c) => c.name === f.column)?.kind;
    if (kind) types[f.name] = kind;
  }
  return { ok: true, church, rows: stmt.all(...args), types };
}

async function execute(input, mtls = false) {
  const { church, op } = input;
  if (op === "health") {
    fs.accessSync(root, fs.constants.W_OK);
    return {
      ok: true,
      version: 1,
      schemaVersion: schemaMigrations.at(-1).version,
      schemaMaintenance: automatic ? { ...automatic.status } : { enabled: false, active: false },
      indexPhase,
      engine: "sqlite",
      release: process.env.STORE_RELEASE,
      offsite: Boolean(process.env.STORE_S3_BUCKET || process.env.STORE_ROLLING_BUCKET),
      rollingBackups: Boolean(process.env.STORE_ROLLING_BUCKET),
      canonicalCreate,
      archive: !!(cold && process.env.STORE_ROLLING_BUCKET),
      mtls: Boolean(process.env.STORE_TLS_DIR),
      boot: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    };
  }
  if (pilot && church !== pilot) throw Error("Wrong pilot");
  if (typeof church !== "string" || !idPattern.test(church)) throw Error("Invalid church");
  if (canonicalCreate && (!mtls || /^(Hchi650pfrH|2ZSd14aDYE4)$/i.test(church) || op.startsWith("drill")))
    throw Error("Outside registration worker scope");
  // During preparation the live file remains authoritative. Any traffic
  // invalidates the candidate. Only a final checkpoint/rename waits here.
  const barrier = automatic?.touch(church);
  if (barrier) await barrier;
  if (op === "archive" || op === "reactivate") {
    if (!cold || !mtls || !process.env.STORE_ROLLING_BUCKET || !/^[a-f0-9-]{36}$/.test(input.token) ||
        (input.digest !== undefined && !/^[a-f0-9]{64}$/.test(input.digest))) throw Error("Invalid archive operation");
    if (automatic?.busy(church) || paused.has(church) || requests.has(church) || writers.has(church) || inProgress.has(church))
      throw Object.assign(Error("Church storage is busy"), { code: "STORE_PAUSED" });
    automatic?.forget(church);
    paused.add(church);
    try {
      evict(church);
      if (op === "archive") return { ok: true, church, digest: await cold.archive(church, input.token) };
      await cold.reactivate(church, input.token, input.digest);
      automatic?.enqueue(church);
      return { ok: true, church };
    } finally { paused.delete(church); }
  }
  if (ironOperations.has(op)) {
    if (!ironwood || !mtls) throw Error("Ironwood operations require its dedicated mTLS worker");
    if (automatic?.busy(church) || paused.has(church) || requests.has(church) || writers.has(church)) throw Error("Ironwood storage is busy");
    paused.add(church);
    try {
      return { ok: true, church, ...(await ironwood.operate(input)) };
    } finally {
      paused.delete(church);
    }
  }
  if (ironwood) {
    if (op === "create" || op.startsWith("drill")) throw Error("Ironwood requires its dedicated import");
    ironwood.assertAvailable();
  }
  // Only fixtures explicitly created by this worker process may be fenced.
  if (op === "drillBackup" || op === "drillFreeze") {
    if (
      !drillFixtures.has(church) ||
      automatic?.busy(church) ||
      paused.has(church) ||
      requests.has(church) ||
      writers.has(church) ||
      inProgress.has(church)
    )
      throw Error("Unknown or busy migration fixture");
    paused.add(church);
    let frozen = false;
    try {
      const file = await snapshot(path.join(root, church + ".sqlite"), church, backups, "drill");
      const result = await require("./s3-backup.cjs").upload(file, church);
      if (op === "drillFreeze") {
        // Even if the directory sync fails, never resume writes to a marked file.
        frozen = true;
        persistFreeze(church, result);
      }
      return { ok: true, church, ...result };
    } finally {
      if (!frozen) paused.delete(church);
    }
  }
  if (paused.has(church)) throw Object.assign(Error("Church storage is paused for restore"), { code: "STORE_PAUSED" });
  requests.set(church, (requests.get(church) || 0) + 1);
  try {
    const result = await executeChurch(input);
    if (op === "query" && input.interactive === true) {
      const entry = input.tx ? transactions.get(input.tx) : cached.get(church);
      if (entry?.pendingIndexes) automatic?.enqueue(church);
    }
    return result;
  } finally {
    const remaining = requests.get(church) - 1;
    if (remaining) requests.set(church, remaining);
    else requests.delete(church);
  }
}

async function executeChurch(input) {
  const { church, module, op } = input;
  const target = path.join(root, church + ".sqlite");
  // A public read may use a short-lived read-only view. It never promotes a
  // church, starts a transaction, updates the backup slots or creates a file.
  if (cold && !cached.has(church) && cold.frozen(church)) {
    if (op !== "query" || input.tx || !/^(membership|attendance|content|doing|giving|messaging)$/.test(module))
      throw Error("Archived church");
    const db = new DatabaseSync(await cold.view(church), { readOnly: true, enableDoubleQuotedStringLiterals: false });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
      const entry = configure(db, readManifest(db, church), true);
      const { stmt, writes } = entry.prepare(input.sql, module);
      if (writes) throw Error("Archived church is read-only");
      return runQuery(church, stmt, input.args, entry.tables);
    } finally { db.close(); }
  }
  if (op === "drillCreate") {
    if (!drillId.test(church) || !process.env.STORE_S3_BUCKET) throw Error("Invalid migration fixture");
    provision(target, church, input.layout);
    drillFixtures.add(church);
    return { ok: true, church };
  }
  if (op === "create") {
    if (canonicalCreate && (church.length !== 11 || Object.keys(input).length !== 2)) throw Error("Registration uses the worker layout");
    const schemaVersion = provision(target, church, canonicalCreate ? desired : input.layout);
    return { ok: true, church, schemaVersion };
  }
  if (op === "begin") {
    await ensureCurrent(target, church);
    const release = await claimWrite(church);
    let entry;
    try {
      const id = randomUUID();
      entry = open(target, church);
      entry.db.setAuthorizer(null);
      entry.db.exec("BEGIN IMMEDIATE");
      entry.db.setAuthorizer(entry.authorize);
      entry.church = church;
      entry.release = release;
      entry.expiry = setTimeout(() => {
        try {
          endTransaction(id, false);
        } catch (err) {
          console.error("Church transaction expiry failed for %s: %s", church, err.message);
        }
      }, transactionMs).unref();
      transactions.set(id, entry);
      return { ok: true, church, id };
    } catch (err) {
      try {
        entry?.db.close();
      } finally {
        release();
      }
      throw err;
    }
  }
  let transaction;
  if (input.tx) {
    transaction = transactions.get(input.tx);
    if (!transaction || transaction.church !== church) throw Error("Invalid transaction");
    if (op === "commit" || op === "rollback") {
      if (op === "commit" && transaction.writes) ironwood?.beforeWrite();
      endTransaction(input.tx, op === "commit");
      return { ok: true, church };
    }
  }
  if (op !== "query" || !/^(membership|attendance|content|doing|giving|messaging)$/.test(module))
    throw Error("Invalid operation");
  const { sql } = input;
  if (transaction) {
    const { stmt, writes } = transaction.prepare(sql, module);
    if (ironwood && writes) transaction.writes = true;
    return runQuery(church, stmt, input.args, transaction.tables);
  }
  await ensureCurrent(target, church);
  const entry = cachedConnection(target, church);
  let prepared = entry.prepare(sql, module);
  if (!prepared.writes) return runQuery(church, prepared.stmt, input.args, entry.tables);
  if (!writers.has(church)) {
    ironwood?.beforeWrite();
    return runQuery(church, prepared.stmt, input.args, entry.tables);
  }
  prepared = null;
  const release = await claimWrite(church);
  try {
    const writer = cachedConnection(target, church);
    const { stmt } = writer.prepare(sql, module);
    ironwood?.beforeWrite();
    return runQuery(church, stmt, input.args, writer.tables);
  } finally {
    release();
  }
}

function startMaintenance() {
  if (maintenanceLock) throw Error("Church store maintenance has already started");
  process.umask(0o077);
  const interval = duration("STORE_BACKUP_INTERVAL_MS", 900000);
  const keep = Number(process.env.STORE_BACKUP_KEEP ?? 3);
  const upgrades = require("./automatic.cjs");
  const lock = lockStore(root);
  let timer;
  try {
    upgrades.cleanup(root, backups);
    // Only the process holding the volume lock may clean interrupted downloads.
    for (const name of fs.readdirSync(root)) {
      if (/^\.cold-(view|copy)-[a-f0-9-]{36}$/.test(name))
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
    const backupPause = { has: church => paused.has(church) || automatic?.busy(church) || migrations.has(church) || ironwood?.skipBackup(church) };
    timer = scheduleBackups(root, backups, interval, keep, { paused: backupPause, inProgress });
    if (process.env.STORE_CONTROL) require("./control.cjs").listen(process.env.STORE_CONTROL, backups, restoreChurch);
    automatic = upgrades.schedule({ root, backups, desired, duration, eligible, evict });
    maintenanceLock = lock;
  } catch (err) {
    clearInterval(timer);
    lock.close();
    throw err;
  }
  process.on("exit", () => {
    clearInterval(timer);
    lock.close();
  });
}

async function restoreChurch(church, source) {
  if (!maintenanceLock) throw Error("Church store maintenance is not running");
  if (pilot && church !== pilot) throw Error("Wrong pilot");
  if (ironwood) throw Error("Ironwood requires its dedicated import");
  if (typeof church !== "string" || !idPattern.test(church)) throw Error("Invalid church");
  const barrier = automatic?.touch(church);
  if (barrier) await barrier;
  if (cold?.frozen(church)) throw Error("Reactivate the church before restoring a backup");
  if (automatic?.busy(church) || paused.has(church) || requests.has(church) || writers.has(church) || inProgress.has(church))
    throw Error("Church storage is busy");
  automatic?.forget(church);
  paused.add(church);
  try {
    evict(church);
    const previous = await restoreInBackground(root, backups, desired, church, source);
    automatic?.enqueue(church);
    return previous;
  } finally {
    paused.delete(church);
  }
}

function serverForWorker(tlsDir) {
  const server = tlsDir
    ? require("node:https").createServer({
        cert: fs.readFileSync(path.join(tlsDir, "server.pem")),
        key: fs.readFileSync(path.join(tlsDir, "server.key")),
        ca: fs.readFileSync(path.join(tlsDir, "client.pem")),
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: "TLSv1.3",
      })
    : http.createServer();
  server.on("request", async (req, res) => {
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
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (!tlsDir && process.env.HOST !== "127.0.0.1" && input?.op !== "health") throw Error("TLS required");
      res.end(JSON.stringify(await execute(input, Boolean(tlsDir && req.socket.authorized))));
    } catch (e) {
      const duplicate = e.errcode === 1555 || e.errcode === 2067;
      res.end(
        JSON.stringify({
          ok: false,
          code: duplicate ? "ER_DUP_ENTRY" : e.code === "STORE_PAUSED" ? "STORE_PAUSED" : "SQLITE_ERROR",
        }),
      );
    }
  });
  return server;
}
if (require.main === module) {
  startMaintenance();
  const server = serverForWorker(process.env.STORE_TLS_DIR);
  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "0.0.0.0");
}
module.exports = { serverForWorker, execute, createTables, restoreChurch, startMaintenance };
