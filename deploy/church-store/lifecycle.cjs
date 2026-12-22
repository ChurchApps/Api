const { DatabaseSync, backup, constants: C } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const {
  upload,
  uploaded,
  receiptPath,
  rollingDestination,
  rollingReceipt,
  rotateWeekly,
  snapshotDigest,
  uploadRolling,
} = require("./s3-backup.cjs");

const idPattern = /^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/;
const filenamePattern = /^([1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)\.sqlite$/;
const offHostRefreshMs = 7 * 24 * 60 * 60 * 1000;
const backupPattern = /^\d{8}T\d{6}\.\d{3}Z-(periodic|pre-upgrade|pre-restore)-[a-f0-9-]+\.sqlite$/;
const duplicate = /^(campuses|settings|playlists)$/i;
const physical = (module, table, version = 2) => (version > 1 || duplicate.test(table) ? module + "_" + table : table);
const key = (module, table, version) => physical(module, table, version).toLowerCase();
const indexName = (table, position) => table + "_idx" + position;
const quote = (name) => {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error("Identifier rejected");
  return '"' + name + '"';
};
const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";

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

function createTable(t, church, version) {
  if (!t.columns.some((c) => c.name === "churchId")) throw Error("Missing church column");
  const name = quote(physical(t.module, t.name, version));
  return "CREATE TABLE " + name + " (" + t.columns.map((c) => column(c, church)).join(",") + ")";
}

function createIndex(t, idx, id, version) {
  const name = physical(t.module, t.name, version);
  return (
    "CREATE " +
    (idx.unique ? "UNIQUE " : "") +
    "INDEX " +
    quote(id) +
    " ON " +
    quote(name) +
    " (" +
    idx.columns.map(quote).join(",") +
    ")"
  );
}

// The initial layout is a shared, immutable receipt. Derive physical indexes
// from that layout and the file version. Preserve every unique constraint, the
// logical layout and the names of all surviving indexes, including gaps.
function physicalIndexes(t, version) {
  const name = physical(t.module, t.name, version);
  const result = new Map();
  const add = (id, idx) => result.set(id, createIndex(t, idx, id, version));
  for (const [i, idx] of t.indexes.entries()) {
    if (version >= 3 && !idx.unique && idx.columns.length === 1 && idx.columns[0] === "churchId") continue;
    add(indexName(name, i), idx);
  }
  if (version >= 3) {
    const addLookup = (suffix, ...columns) => {
      if (columns.every((c) => t.columns.some((col) => col.name === c))) {
        add(name + "_v3_" + suffix, { columns });
      }
    };
    if (name === "membership_people") addLookup("directory", "removed", "lastName", "firstName");
    if (name === "messaging_messages") addLookup("timeline", "conversationId", "timeSent");
    if (name === "doing_plans") addLookup("upcoming", "planTypeId", "serviceDate");
    if (name === "doing_times") addLookup("plan", "planId");
  }
  return result;
}

function upgradeIndexes({ db, layout, previousVersion, physicalVersion }) {
  for (const t of layout) {
    const previous = physicalIndexes(t, previousVersion);
    const next = physicalIndexes(t, physicalVersion);
    for (const id of previous.keys()) if (next.get(id) !== previous.get(id)) db.exec("DROP INDEX " + quote(id));
    for (const [id, sql] of next) if (previous.get(id) !== sql) db.exec(sql);
  }
  // Analyze selectively after DDL. Running this on every open could turn a
  // read-only visit into a write and cause an otherwise unnecessary upload.
  db.exec("PRAGMA optimize=0x10002");
}

// Set this before the first write. Never resize an existing church or recovery copy.
function beginNewChurch(db) {
  db.exec("PRAGMA page_size=2048; BEGIN");
}

function createTables(db, church, layout, version = schemaMigrations.length) {
  for (const t of layout) {
    db.exec(createTable(t, church, version));
    for (const sql of physicalIndexes(t, version).values()) db.exec(sql);
  }
}

// The old user_version was an arbitrary per-file counter. Only trust it as a
// release number in a marked file with the complete matching migration log.
const applicationId = 0x42315351; // B1SQ
const historySql =
  "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, appliedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)";
const schemaMigrations = [
  { version: 1, name: "2026-12-13_manifest_baseline" },
  // Existing v1 files are only supported as recovery sources.
  { version: 2, name: "2026-12-14_module_table_prefixes", baseline: true },
  { version: 3, name: "2026-12-16_single_church_indexes", indexes: true, up: upgradeIndexes },
  // Append required steps here. layout(layout) maps the immutable baseline to
  // the current schema for fresh files. up(ctx) transforms existing data in
  // the same transaction as the ledger. See MIGRATIONS.md for a rebuild.
];

// The phase selects the index layout for newly created files. Existing v2
// and v3 files have the same logical schema. Never rebuild indexes on access.
const indexPhase = process.env.STORE_INDEX_PHASE || (process.env.STORE_BACKUP_STAGE ? "pause" : "all");
if (!["pause", "canary", "all"].includes(indexPhase)) throw Error("Invalid STORE_INDEX_PHASE");
// A required release can pass v3 without claiming the optional indexes were
// installed. Record that choice explicitly, never accept an unexplained gap.
function physicalVersionForSteps(steps) {
  return steps.findLast(step => step.indexes && !step.deferred)?.version ?? Math.min(2, steps.length);
}

function targetSteps(current = 0, creating = "", steps = schemaMigrations) {
  if (!current && (indexPhase === "all" ||
      (indexPhase === "canary" && /^IDX16[A-Za-z0-9_-]{6}$/.test(creating)))) return steps;
  // Leave optional releases off the end of the ledger. If a required step
  // follows, use an explicit placeholder until the index job commits.
  const pending = step => step.indexes && step.version > current;
  if (!steps.some(pending)) return steps;
  const last = steps.findLastIndex(step => !pending(step));
  return steps.slice(0, last + 1).map(step => pending(step)
    ? { version: step.version, name: step.name + "_deferred", indexes: true, deferred: true, up() {} }
    : step);
}

function checkSequence(steps) {
  if (
    !steps.length ||
    steps.some((s, i) => s.version !== i + 1 || !s.name || (i && !s.baseline && typeof s.up !== "function") ||
      s.up?.constructor.name === "AsyncFunction" || (s.indexes && (s.version < 3 || s.layout || s.baseline)) || (s.layout !== undefined && typeof s.layout !== "function"))
  )
    throw Error("Invalid SQLite migration sequence");
}

function recordStep(db, step) {
  db.prepare("INSERT INTO schema_migrations(version,name) VALUES (?,?)").run(step.version, step.name);
  db.exec("PRAGMA user_version=" + step.version);
}

function initializeSchema(db, steps = schemaMigrations) {
  checkSequence(steps);
  db.exec(historySql);
  db.exec("PRAGMA application_id=" + applicationId);
  // A new empty file already has the final layout. Historical data conversions
  // only apply to older files. The same holds for a current MySQL import.
  for (const step of steps) recordStep(db, step);
}

function readHistory(db, steps) {
  checkSequence(steps);
  const version = db.prepare("PRAGMA user_version").get().user_version;
  const marker = db.prepare("PRAGMA application_id").get().application_id;
  const history = db.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_migrations'").get();
  if (version < 0) throw Error("Invalid schema version");
  // The demo disk still holds unmarked v1 files. New files always have history.
  if (!marker && !history)
    return { version, legacy: true, physicalVersion: process.env.STORE_BACKUP_STAGE === "demo" ? 1 : Math.min(steps.length, 2) };
  if (marker !== applicationId || history?.sql !== historySql) throw Error("Invalid SQLite migration history");
  if (version > steps.length) throw Error("Database requires a newer church store");
  const applied = db.prepare("SELECT version,name FROM schema_migrations ORDER BY version").all();
  let physicalVersion = Math.min(version, 2);
  let deferred = false;
  if (!version || applied.length !== version) throw Error("Inconsistent SQLite migration history");
  for (const [i, receipt] of applied.entries()) {
    const step = steps[i];
    const name = step.deferred ? step.name : step.name + "_deferred";
    const skipped = step.indexes && receipt.name === name;
    // Only a subsequent required migration can justify a placeholder.
    // Installed index revisions must always form a contiguous prefix.
    if (receipt.version !== step.version || (!skipped && receipt.name !== step.name) ||
        (skipped && steps[version - 1].indexes) || (step.indexes && !skipped && deferred))
      throw Error("Inconsistent SQLite migration history");
    if (skipped) deferred = true;
    else if (step.indexes) physicalVersion = step.version;
  }
  return { version, legacy: false, physicalVersion };
}

function physicalVersion(db, steps = schemaMigrations) {
  return readHistory(db, steps).physicalVersion;
}

function readManifest(db, church, steps = schemaMigrations) {
  const rows = db.prepare("SELECT church, layout FROM manifest").all();
  if (rows.length !== 1 || rows[0].church !== church) throw Error("Church mismatch");
  const meta = { layout: JSON.parse(rows[0].layout), ...readHistory(db, steps) };
  // Unmarked snapshots have an arbitrary counter. Identify their physical
  // table names by the entire verified schema, never by the destination host.
  if (meta.legacy && steps.length > 1) {
    meta.physicalVersion = 2;
    try { verifySchema(db, church, meta); }
    catch {
      meta.physicalVersion = 1;
      verifySchema(db, church, meta);
    }
  }
  return meta;
}

function validateLayout(layout, version = 2) {
  if (!Array.isArray(layout) || !layout.length) throw Error("Missing schema");
  const names = new Set();
  for (const t of layout) {
    quote(t.name);
    if (!/^(membership|attendance|content|doing|giving|messaging)$/.test(t.module))
      throw Error("Invalid schema module");
    const logicalName = t.name.toLowerCase();
    const name = key(t.module, t.name, version);
    if (
      names.has(name) ||
      logicalName === "manifest" ||
      logicalName === "schema_migrations" ||
      logicalName.startsWith("sqlite_")
    )
      throw Error("Invalid schema table");
    names.add(name);
    const columns = new Set();
    for (const c of t.columns) {
      quote(c.name);
      if (columns.has(c.name.toLowerCase()) || typeof c.kind !== "string" || !/^[a-z][a-z0-9_]*$/.test(c.kind))
        throw Error("Invalid schema column");
      columns.add(c.name.toLowerCase());
    }
    if (!t.columns.some((c) => c.name === "churchId")) throw Error("Missing church column");
    if (t.columns.filter((c) => c.pk).length > 1) throw Error("Composite primary keys require a migration");
    for (const [i, idx] of t.indexes.entries()) {
      const physicalIndex = indexName(name, i);
      if (names.has(physicalIndex)) throw Error("Invalid schema index");
      names.add(physicalIndex);
      if (!Array.isArray(idx.columns) || !idx.columns.length) throw Error("Missing index columns");
      for (const c of idx.columns) {
        quote(c);
        if (!columns.has(c.toLowerCase())) throw Error("Invalid index column");
      }
    }
  }
  return layout;
}

const indexKey = (i) => JSON.stringify([Boolean(i.unique), i.columns.map((c) => c.toLowerCase())]);

function planUpgrade(church, current, desired) {
  validateLayout(current);
  const tables = new Map(desired.map((t) => [key(t.module, t.name), t]));
  const layout = [];
  const additions = [];
  const alterations = [];
  for (const old of current) {
    const name = key(old.module, old.name);
    const next = tables.get(name);
    if (!next || old.module !== next.module || old.name !== next.name) throw Error("Table removed or renamed: " + name);
    tables.delete(name);
    const oldNames = new Set(old.columns.map((c) => c.name));
    const nextColumns = new Map(next.columns.map((c) => [c.name, c]));
    for (const c of old.columns) {
      const updated = nextColumns.get(c.name);
      if (!updated || c.kind !== updated.kind || column(c, church) !== column(updated, church))
        throw Error("Column removed or changed: " + name + "." + c.name);
    }
    const columns = next.columns.filter((c) => !oldNames.has(c.name));
    for (const c of columns) {
      if (c.pk || c.def === "CURRENT_TIMESTAMP" || (c.required && c.def == null))
        throw Error("Column requires an explicit migration: " + name + "." + c.name);
    }
    const remainingIndexes = new Map();
    for (const index of next.indexes) {
      const signature = indexKey(index);
      remainingIndexes.set(signature, [...(remainingIndexes.get(signature) || []), index]);
    }
    for (const i of old.indexes) {
      const matches = remainingIndexes.get(indexKey(i));
      if (!matches?.length) throw Error("Index removed or changed: " + name);
      matches.pop();
    }
    const indexes = [...remainingIndexes.values()].flat();
    layout.push({ ...old, columns: [...old.columns, ...columns], indexes: [...old.indexes, ...indexes] });
    if (columns.length || indexes.length) alterations.push({ table: old, columns, indexes });
  }
  for (const table of tables.values()) additions.push(table);
  if (!alterations.length && !additions.length) return null;
  return { layout: [...layout, ...additions], additions, alterations };
}

function requireDataMigration(db, current, plan) {
  if (!plan?.additions.some((t) => t.module === "membership" && /^(customFields|customFieldValues)$/.test(t.name)))
    return;
  for (const legacy of ["personFields", "personFieldValues"]) {
    if (
      current.some((t) => t.module === "membership" && t.name === legacy) &&
      db.prepare("SELECT 1 FROM " + quote(physical("membership", legacy)) + " LIMIT 1").get()
    )
      throw Error("Legacy person fields need conversion");
  }
}

// SQLite's ADD COLUMN inserts a space after the comma in the stored CREATE text.
function schemaTokens(sql) {
  return JSON.stringify(sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|[^\s]/g));
}

function verifySchema(db, church, { layout, legacy, physicalVersion: version }) {
  validateLayout(layout, version);
  const actual = new Map(
    db
      .prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name != 'manifest'")
      .all()
      .map((entry) => [entry.name, entry.sql]),
  );
  if (!legacy) actual.delete("schema_migrations");
  if (legacy || version === 1) {
    const manifest = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='manifest'").get();
    if (!manifest || schemaTokens(manifest.sql) !== schemaTokens("CREATE TABLE manifest (church TEXT PRIMARY KEY,layout TEXT NOT NULL)"))
      throw Error("Unexpected legacy manifest");
  }
  for (const t of layout) {
    const name = physical(t.module, t.name, version);
    const expected = [
      [name, createTable(t, church, version)],
      ...physicalIndexes(t, version),
    ];
    for (const [object, sql] of expected) {
      const stored = actual.get(object);
      // CREATE statements usually round-trip byte for byte. Only tokenize
      // when SQLite may have reformatted the SQL (e.g. ALTER TABLE).
      if (typeof stored !== "string" || (stored !== sql && schemaTokens(stored) !== schemaTokens(sql)))
        throw Error("Unexpected database schema: " + object);
      actual.delete(object);
    }
  }
  if (actual.size) throw Error("Unexpected database objects");
}

// Skip the additive planner only for the exact worker layout serialized at boot.
// Check the on-disk SQL and full migration history on every cold open.
function currentManifest(db, church, layout, serialized) {
  const rows = db.prepare("SELECT church, layout FROM manifest").all();
  if (rows.length !== 1 || rows[0].church !== church) throw Error("Church mismatch");
  const history = readHistory(db, schemaMigrations);
  if (history.legacy || history.version !== targetSteps(history.physicalVersion).length) return null;
  const exact = rows[0].layout === serialized;
  const meta = { layout: exact ? layout : JSON.parse(rows[0].layout), ...history };
  if (!exact && planUpgrade(church, meta.layout, layout)) return null;
  verifySchema(db, church, meta);
  return meta;
}

function verify(db, church, steps = schemaMigrations) {
  db.exec("PRAGMA trusted_schema=OFF");
  const meta = readManifest(db, church, steps);
  verifySchema(db, church, meta);
  const checks = db.prepare("PRAGMA integrity_check").all();
  if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw Error("Database integrity check failed");
  return meta;
}

function applyAdditions(db, church, plan, version) {
  if (plan) {
    createTables(db, church, plan.additions, version);
    for (const { table, columns, indexes } of plan.alterations) {
      for (const c of columns)
        db.exec("ALTER TABLE " + quote(physical(table.module, table.name)) + " ADD COLUMN " + column(c, church));
      const updated = { ...table, columns: [...table.columns, ...columns], indexes: [...table.indexes, ...indexes] };
      const old = physicalIndexes(table, version);
      for (const [id, sql] of physicalIndexes(updated, version)) if (!old.has(id)) db.exec(sql);
    }
    if (
      db.prepare("UPDATE manifest SET layout = ? WHERE church = ?").run(JSON.stringify(plan.layout), church).changes !==
      1
    )
      throw Error("Manifest update failed");
  }
}

function syncPath(file) {
  const fd = fs.openSync(file, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error("Database must be a regular file");
  return stat;
}

function assertStandalone(file) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) throw Error("Unexpected SQLite sidecar: " + suffix);
  }
}

async function snapshot(target, church, backups, reason, steps = schemaMigrations) {
  if (!regular(target)) throw Error("Missing database");
  const dir = path.join(backups, church);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const timestamp = new Date().toISOString().replaceAll(/[-:]/g, "");
  const name = `${timestamp}-${reason}-${randomUUID()}.sqlite`;
  const temp = path.join(dir, "." + name);
  const dest = path.join(dir, name);
  try {
    const source = new DatabaseSync(target, { readOnly: true });
    try {
      if (source.prepare("PRAGMA journal_mode").get().journal_mode === "wal") {
        // Pin a committed WAL view so a busy church cannot keep restarting its backup.
        source.exec("BEGIN");
        source.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
      }
      await backup(source, temp, { rate: 128 });
    } finally {
      source.close();
    }
    fs.chmodSync(temp, 0o600);
    const check = new DatabaseSync(temp);
    try {
      if (check.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
        throw Error("Backup could not be made standalone");
      verify(check, church, steps);
    } finally {
      check.close();
    }
    assertStandalone(temp);
    syncPath(temp);
    fs.renameSync(temp, dest);
    syncPath(dir);
    syncPath(backups);
    return dest;
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(temp + suffix, { force: true });
  }
}

function runInBackground(operation, ...args) {
  return new Promise((resolve, reject) => {
    const env =
      operation === "restore" && process.env.STORE_S3_BUCKET ? { STORE_S3_BUCKET: process.env.STORE_S3_BUCKET } : {};
    env.STORE_INDEX_PHASE = indexPhase;
    if (process.env.STORE_BACKUP_STAGE) env.STORE_BACKUP_STAGE = process.env.STORE_BACKUP_STAGE;
    const worker = new Worker(__filename, { workerData: { operation, args }, execArgv: [], env });
    worker.once("message", ({ value, error }) => {
      if (error) reject(Error(error));
      else resolve(value);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(Error("SQLite maintenance worker exited before responding (" + code + ")")));
  });
}

function needsUpgrade(church, meta, desired, steps) {
  // Explicit migrations can reconcile a rename before the additive planner
  // checks the final layout. Never guess how to convert existing data.
  const version = meta.legacy ? 0 : meta.version;
  if (!meta.legacy && steps.slice(version).some((s) => s.baseline))
    throw Error("Snapshot predates the worker baseline");
  if (steps.slice(version).some((s) => s.up && s.up !== upgradeIndexes)) return true;
  if (meta.physicalVersion < physicalVersionForSteps(steps.slice(0, version))) return true;
  return Boolean(planUpgrade(church, meta.layout, desired ?? meta.layout) || version < steps.length);
}

// Only trusted, checked-in migration code supplies SQL expressions. Keep
// churchId verbatim, rebuild the tenant constraint and indexes, and abort on
// conflicting keys or unaccounted rows rather than silently dropping data.
function rebuildTable(db, church, version, from, to, expressions = {}) {
  if (from.module !== to.module || Object.hasOwn(expressions, "churchId")) throw Error("Invalid table conversion");
  const source = quote(physical(from.module, from.name, version));
  const target = quote(physical(to.module, to.name, version));
  const old = quote("_upgrade_" + randomUUID().replaceAll("-", ""));
  const columns = to.columns.map(c => quote(c.name)).join(",");
  const values = to.columns.map(c => {
    if (Object.hasOwn(expressions, c.name)) return "(" + expressions[c.name] + ")";
    if (!from.columns.some(prior => prior.name === c.name && prior.kind === c.kind))
      throw Error("Missing conversion for " + c.name);
    return quote(c.name);
  }).join(",");
  if (Object.keys(expressions).some(name => !to.columns.some(c => c.name === name))) throw Error("Unknown conversion column");
  db.exec("ALTER TABLE " + source + " RENAME TO " + old);
  db.exec(createTable(to, church, version));
  const before = db.prepare("SELECT count(*) AS n FROM " + old).get().n;
  const copied = db.prepare("INSERT INTO " + target + " (" + columns + ") SELECT " + values + " FROM " + old).run().changes;
  if (copied !== before) throw Error("Conversion row count mismatch");
  db.exec("DROP TABLE " + old);
  for (const sql of physicalIndexes(to, version).values()) db.exec(sql);
}

function releasedLayout(layout, steps = schemaMigrations) {
  checkSequence(steps);
  let result = validateLayout(layout);
  for (const step of steps) if (step.layout) result = validateLayout(step.layout(structuredClone(result)));
  return result;
}

function runStep(db, church, layout, step, version, previousVersion) {
  const next = step.layout && validateLayout(step.layout(structuredClone(layout)));
  const context = {
    db, church, layout: structuredClone(layout), next, physicalVersion: version, previousVersion,
    rebuildTable: (from, to, expressions) => rebuildTable(db, church, version, from, to, expressions)
  };
  if (step.version <= 3 || step.up === upgradeIndexes) return step.up?.(context);
  // The worker owns transaction boundaries. An accidental COMMIT in an
  // authored migration must not make half a release durable.
  db.setAuthorizer(action => [C.SQLITE_TRANSACTION, C.SQLITE_ATTACH, C.SQLITE_DETACH, C.SQLITE_PRAGMA].includes(action)
    ? C.SQLITE_DENY : C.SQLITE_OK);
  try {
    const result = step.up(context);
    if (next && result !== undefined) throw Error("Use only one migration layout");
    return next ?? result;
  } finally { db.setAuthorizer(null); }
}

function upgradeInTransaction(db, church, meta, desired, steps) {
  let current = meta.layout;
  const version = physicalVersionForSteps(steps);
  if (meta.legacy) {
    db.exec(historySql);
    db.exec("PRAGMA application_id=" + applicationId);
  }
  let installed = Math.max(2, meta.physicalVersion);
  const applied = meta.legacy ? 0 : meta.version;
  // Reconcile earlier deferrals against today's table names. Never replay
  // later data migrations or use a future index layout during a rebuild.
  for (const step of steps.slice(0, applied)) {
    if (!step.indexes || step.deferred || step.version <= installed) continue;
    upgradeIndexes({ db, layout: current, previousVersion: installed, physicalVersion: step.version });
    const updated = db.prepare("UPDATE schema_migrations SET name=?, appliedAt=CURRENT_TIMESTAMP WHERE version=? AND name=?")
      .run(step.name, step.version, step.name + "_deferred");
    if (updated.changes !== 1) throw Error("Inconsistent deferred index history");
    installed = step.version;
  }
  for (const step of steps.slice(applied)) {
    const previous = installed;
    if (step.indexes && !step.deferred) installed = step.version;
    const result = runStep(db, church, current, step, installed, previous);
    if (result !== undefined) {
      current = validateLayout(result);
      if (db.prepare("UPDATE manifest SET layout=? WHERE church=?").run(JSON.stringify(current), church).changes !== 1)
        throw Error("Manifest update failed");
    }
    recordStep(db, step);
  }
  const plan = planUpgrade(church, current, desired ?? current);
  requireDataMigration(db, current, plan);
  applyAdditions(db, church, plan, version);
  return verify(db, church, steps);
}

// Reconcile verified physical names without rewriting any rows. Old and
// new names may overlap, so stage all renamed objects before final naming.
function reconcileNames({ db, layout }) {
  validateLayout(layout);
  const changes = layout.map(table => ({
    table, from: physical(table.module, table.name, 1), to: physical(table.module, table.name, 2)
  })).filter(change => change.from !== change.to);
  for (const change of changes) {
    for (const name of physicalIndexes(change.table, 1).keys()) db.exec("DROP INDEX " + quote(name));
    change.temp = quote("_rename_" + randomUUID().replaceAll("-", ""));
    db.exec("ALTER TABLE " + quote(change.from) + " RENAME TO " + change.temp);
  }
  for (const { table, temp, to } of changes) {
    db.exec("ALTER TABLE " + temp + " RENAME TO " + quote(to));
    for (const sql of physicalIndexes(table, 2).values()) db.exec(sql);
  }
}

function requiredSteps(meta, steps, desired, { indexes = false, recovery = false } = {}) {
  const current = meta.physicalVersion === 1 ? 2 : meta.legacy ? 0 : meta.physicalVersion;
  const selected = indexes ? steps : targetSteps(current, "", steps);
  if (meta.physicalVersion !== 1 || !selected[1]?.baseline) return selected;
  // Current workers leave direct legacy reads alone. Allow normalization
  // only on verified recovery copies or when a later release requires it.
  if (!desired || (!recovery && selected.length <= 3)) throw Error("Snapshot predates the worker baseline");
  return selected.with(1, { version: 2, name: selected[1].name, up: reconcileNames });
}

function pendingUpgrade(db, church, desired, { indexes = false, steps = schemaMigrations } = {}) {
  const meta = readManifest(db, church, steps);
  return needsUpgrade(church, meta, desired, requiredSteps(meta, steps, desired, { indexes, recovery: true }));
}

async function confirmBackup(previous, locked, desired, steps, church) {
  if (!process.env.STORE_S3_BUCKET) return;
  // Reuse a confirmed rolling backup only for an exact index-only match.
  const destination = rollingDestination();
  const indexesOnly = !locked.legacy && locked.physicalVersion === 2 && physicalVersionForSteps(steps) === 3 &&
    steps.length === Math.max(locked.version, 3) && !planUpgrade(church, locked.layout, desired ?? locked.layout);
  const existing = destination && indexesOnly && rollingReceipt(path.dirname(previous), destination).current;
  if (!existing || existing.sha256 !== await snapshotDigest(previous)) await upload(previous, church);
}

// The owner excludes the scheduled sweep for the lifetime of this job.
// Only a verified active file can refresh stable keys. Neither restore nor
// archive reads may replace the current backup with a historical version.
async function protectPrepared(copy, target, church, backups, current, prior, desired, selected) {
  if (path.basename(target) !== church + ".sqlite") throw Error("Unexpected active source");
  const dir = path.join(backups, church);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const sha = await snapshotDigest(copy);
  const destination = rollingDestination();
  if (destination) {
    if (!desired) throw Error("Missing approved layout");
    const saved = rollingReceipt(dir, destination);
    let weeklyDue = !saved.weekly || Date.now() - Date.parse(saved.weekly.uploadedAt) >= offHostRefreshMs;
    for (const slot of ["current", "weekly"]) {
      if (!current()) return false;
      if (slot === "weekly" && weeklyDue) {
        try {
          await rotateWeekly(church, destination, dir);
        } catch (err) {
          // The confirmed current key already protects this upgrade. Leave the
          // old weekly copy alone and let the next sweep retry the rotation.
          console.error("Church S3 biweekly backup failed for %s: %s", church, err.message);
          weeklyDue = false;
        }
        if (!current()) return false;
      }
      if (slot === "current" ? saved.current?.sha256 !== sha : weeklyDue)
        await uploadRolling(copy, church, destination, slot, sha, dir);
    }
    const receipt = rollingReceipt(dir, destination);
    if (receipt.current?.sha256 !== sha || !receipt.weekly || (weeklyDue && receipt.weekly.sha256 !== sha))
      throw Error("Missing rolling upgrade confirmation");
  }
  // A cancellation just before the final owner fence may leave a verified
  // pre-upgrade snapshot. Reuse matching bytes on retry, never prune history.
  const last = fs.readdirSync(dir).filter(name => backupPattern.exec(name)?.[1] === "pre-upgrade").sort().at(-1);
  const existing = last && path.join(dir, last);
  let previous;
  if (existing && regular(existing)) {
    assertStandalone(existing);
    if (await snapshotDigest(existing) === sha) previous = existing;
  }
  if (!current()) return false;
  if (!previous) {
    previous = path.join(dir, path.basename(copy));
    fs.linkSync(copy, previous);
    syncPath(dir);
    syncPath(backups);
  }
  if (!destination) await confirmBackup(previous, prior, desired, selected, church);
  return current();
}

// Called on a background thread. Never write the live file or hold a source
// write lock. The owner must recheck generation and drain handles before swap.
async function prepareUpgrade(target, church, desired, backups, temp,
  { indexes = false, steps = schemaMigrations, current = () => true, readOnlyView = false } = {}) {
  if (typeof church !== "string" || !idPattern.test(church) || !regular(target) || regular(temp) || !path.isAbsolute(temp))
    throw Error("Invalid working copy");
  assertStandalone(temp);
  const source = new DatabaseSync(target, { readOnly: true });
  try {
    source.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const meta = readManifest(source, church, steps);
    if (!needsUpgrade(church, meta, desired, requiredSteps(meta, steps, desired, { indexes, recovery: true }))) {
      if (readOnlyView) verify(source, church, steps);
      else verifySchema(source, church, meta);
      return { changed: false, version: meta.version, physicalVersion: meta.physicalVersion };
    }
  } finally { source.close(); }

  const stale = { changed: false, stale: true };
  if (!current()) return stale;
  const root = readOnlyView ? path.dirname(temp) : backups;
  if (!readOnlyView) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(root, ".prepare-"));
  let ownsCopy = false;
  let ready = false;
  try {
    const copy = await snapshot(target, church, scratch, "pre-upgrade", steps);
    if (!current()) return stale;
    fs.copyFileSync(copy, temp, fs.constants.COPYFILE_EXCL);
    ownsCopy = true;
    fs.chmodSync(temp, 0o600);
    const db = new DatabaseSync(temp);
    let prior, result, selected;
    try {
      db.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
      prior = readManifest(db, church, steps);
      selected = requiredSteps(prior, steps, desired, { indexes, recovery: true });
      if (!needsUpgrade(church, prior, desired, selected)) return stale;
      result = upgradeInTransaction(db, church, prior, desired, selected);
      db.exec("COMMIT");
      if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete")
        throw Error("Prepared file is not standalone");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
    assertStandalone(temp);
    syncPath(temp);
    if (!current()) return stale;
    if (!readOnlyView && !await protectPrepared(copy, target, church, backups, current, prior, desired, selected))
      return stale;
    ready = true;
    return { changed: true, version: result.version, physicalVersion: result.physicalVersion };
  } finally {
    if (ownsCopy && !ready) fs.rmSync(temp, { force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Legacy callers explicitly requesting the full v3 sequence are the pinned
// offline index installer and the two dedicated release tools. New releases
// default to applying only mandatory changes, even with an injected sequence.
async function migrate(target, church, desired, backups, explicitSteps, { indexes = explicitSteps?.length === 3 } = {}) {
  let steps = explicitSteps ?? schemaMigrations;
  if (!regular(target)) throw Error("Missing database");
  const db = new DatabaseSync(target);
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const meta = readManifest(db, church, steps);
    steps = requiredSteps(meta, steps, desired, { indexes });
    if (!needsUpgrade(church, meta, desired, steps)) {
      verifySchema(db, church, meta);
      return false;
    }
    // Reserve the write lock before taking the SQLite snapshot from a separate reader.
    db.exec("ROLLBACK; BEGIN IMMEDIATE");
    const locked = verify(db, church, steps);
    if (!needsUpgrade(church, locked, desired, steps)) return false;
    const previous = await snapshot(target, church, backups, "pre-upgrade", steps);
    await confirmBackup(previous, locked, desired, steps, church);
    upgradeInTransaction(db, church, locked, desired, steps);
    db.exec("COMMIT");
    return true;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

function configuredLayout(file) {
  if (!file) return null;
  if (!path.isAbsolute(file)) throw Error("STORE_LAYOUT must be an absolute path");
  return releasedLayout(JSON.parse(fs.readFileSync(file, "utf8")));
}

function lockStore(root) {
  const lock = path.join(root, ".maintenance-lock.sqlite");
  regular(lock);
  const db = new DatabaseSync(lock);
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (err) {
    db.close();
    throw Error("Another church store worker or restore is using " + root, { cause: err });
  }
}

function revision(target, { guardedUpgrade = false } = {}) {
  // WAL commits can leave the main file's metadata untouched.
  return ["", "-wal", "-journal"]
    .map((suffix) => {
      const stat = fs.lstatSync(target + suffix, { bigint: true, throwIfNoEntry: false });
      if (!stat || (suffix && stat.size === 0n)) return "-";
      if (!stat.isFile()) throw Error("Unexpected SQLite file type");
      // SQLite can refresh ownership on each WAL open as root. That changes
      // ctime even when the same WAL has no new commits. Only the upgrade
      // worker also holds a data_version guard and an owner admission fence.
      if (guardedUpgrade && suffix === "-wal")
        return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.uid, stat.gid, stat.mode, stat.nlink].join("/");
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
    })
    .join(" ");
}

// Retain the most recent local copy and all S3 backups. Only discard an
// older, byte-verified periodic snapshot. No other backup type is eligible.
// An immediately superseded receipt is available to the running scheduler;
// an out-of-band cleanup may only use the two currently verified hashes.
const periodicFile = /^\d{8}T\d{6}\.\d{3}Z-periodic-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.sqlite$/;
async function retainRolling(dir, destination, { apply, previous, copy } = {}) {
  const result = { eligible: 0, bytes: 0, removed: 0, divergent: 0, verified: false };
  if (!fs.lstatSync(dir).isDirectory()) return result;
  const names = fs.readdirSync(dir).filter(name => periodicFile.test(name)).sort();
  if (names.length < 2) return result;
  const latest = path.join(dir, names.pop());
  const receiptFile = path.join(dir, ".rolling.json");
  if (!regular(receiptFile) || !regular(latest)) return result;
  const receipt = rollingReceipt(dir, destination);
  if (!receipt.current || !receipt.weekly) return result;
  if (Date.now() - Date.parse(receipt.weekly.uploadedAt) > offHostRefreshMs ||
      [receipt.current, receipt.weekly].some(slot => Date.parse(slot.uploadedAt) > Date.now() + 60_000)) return result;
  if (copy && (copy.file !== latest || copy.sha256 !== receipt.current.sha256)) return result;
  const protectedRevision = revision(latest);
  // The two-week copy never makes more local files eligible for removal.
  const confirmed = new Set([receipt.current.sha256, receipt.weekly.sha256]);
  if (previous?.current && previous?.weekly) confirmed.add(previous.current.sha256);
  assertStandalone(latest);
  if (await snapshotDigest(latest) !== receipt.current.sha256) return result;
  result.verified = true;
  for (const name of names) {
    const candidate = path.join(dir, name);
    const stat = regular(candidate);
    if (!stat || stat.nlink !== 1 || regular(receiptPath(candidate))) continue;
    const before = revision(candidate);
    assertStandalone(candidate);
    if (!confirmed.has(await snapshotDigest(candidate))) {
      result.divergent++;
      continue;
    }
    assertStandalone(latest);
    assertStandalone(candidate);
    if (!regular(receiptFile) || regular(receiptPath(candidate))) break;
    const live = rollingReceipt(dir, destination);
    if (live.current?.sha256 !== receipt.current.sha256 || live.weekly?.sha256 !== receipt.weekly.sha256 ||
        revision(latest) !== protectedRevision || revision(candidate) !== before) break;
    result.bytes += stat.blocks * 512;
    result.eligible++;
    if (apply) {
      fs.unlinkSync(candidate);
      result.removed++;
    }
  }
  return result;
}

async function rollBackups(target, church, backups, before, destination, saved) {
  const dir = path.join(backups, church);
  const receipt = rollingReceipt(dir, destination);
  const weeklyDue = !receipt.weekly || Date.now() - Date.parse(receipt.weekly.uploadedAt) >= offHostRefreshMs;
  // Imports seed both verified slots before linking an untouched file. Any WAL,
  // rollback journal or database revision change returns to normal snapshotting.
  if (!weeklyDue && receipt.current?.revision === before) return false;
  let copy = saved.get(church);
  if (copy?.revision === before && copy.sha256 === receipt.current?.sha256 && !weeklyDue) return false;

  if (copy?.revision !== before || !regular(copy.file)) {
    const file = await runInBackground("snapshot", target, church, backups, "periodic");
    copy = { file, sha256: await snapshotDigest(file) };
    // The snapshot pins a committed WAL view. Recheck next time if a write
    // may have committed between sampling the revision and finishing the copy.
    if (revision(target) === before) copy.revision = before;
    saved.set(church, copy);
  }

  for (const slot of ["current", "weekly"]) {
    const due = slot === "current" ? copy.sha256 !== receipt.current?.sha256 : weeklyDue;
    if (!due) continue;
    try {
      // A failed move skips the weekly upload, so the old copy is never lost.
      if (slot === "weekly") await rotateWeekly(church, destination, dir);
      await uploadRolling(copy.file, church, destination, slot, copy.sha256);
    } catch (err) {
      console.error("Church S3 %s backup failed for %s: %s", slot, church, err.message);
    }
  }
  return { previous: receipt, copy };
}

function scheduleBackups(root, backups, interval, keep, { paused = new Set(), inProgress = new Set() } = {}) {
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2 ** 31 - 1)
    throw Error("Invalid STORE_BACKUP_INTERVAL_MS");
  if (!Number.isSafeInteger(keep) || keep < 0) throw Error("Invalid STORE_BACKUP_KEEP");
  const destination = rollingDestination();
  const legacyOffHost = !destination && Boolean(process.env.STORE_S3_BUCKET);
  const pilot = process.env.STORE_SINGLE_PILOT;
  let active = false;
  const saved = new Map();
  const sweep = async () => {
    if (active) return;
    active = true;
    try {
      for (const file of fs.readdirSync(root, { withFileTypes: true })) {
        const church = filenamePattern.exec(file.name)?.[1];
        if (!church || (pilot && church !== pilot) || !file.isFile() || paused.has(church)) continue;
        inProgress.add(church);
        try {
          const target = path.join(root, file.name);
          const before = revision(target);
          if (destination) {
            const rolled = await rollBackups(target, church, backups, before, destination, saved);
            if (!rolled) continue;
            if (keep === 1) {
              await retainRolling(path.join(backups, church), destination, { apply: true, ...rolled });
              continue;
            }
          } else {
            const last = saved.get(church);
            if (last?.revision !== before || (legacyOffHost && Date.now() - last.time >= offHostRefreshMs)) {
              await runInBackground("snapshot", target, church, backups, "periodic");
              if (revision(target) === before) saved.set(church, { revision: before, time: Date.now() });
            } else if (!legacyOffHost) {
              continue;
            }
          }

          const dir = path.join(backups, church);
          const snapshots = fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && backupPattern.test(entry.name))
            .map((entry) => entry.name)
            .sort();
          if (legacyOffHost) {
            for (const name of snapshots) {
              const file = path.join(dir, name);
              try {
                if (!uploaded(file)) await upload(file, church);
              } catch (err) {
                console.error("Church S3 backup failed for %s/%s: %s", church, name, err.message);
              }
            }
          }
          if (keep > 0) {
            const expired = snapshots.filter((name) => backupPattern.exec(name)[1] === "periodic").slice(0, -keep);
            for (const old of expired) {
              const file = path.join(dir, old);
              if (legacyOffHost && !uploaded(file)) continue;
              fs.unlinkSync(file);
              fs.rmSync(receiptPath(file), { force: true });
            }
          }
        } catch (err) {
          console.error("Church backup failed for %s: %s", church, err.message);
        } finally {
          inProgress.delete(church);
        }
      }
    } catch (err) {
      console.error("Church backup scan failed: %s", err.message);
    } finally {
      active = false;
    }
  };
  const timer = setInterval(sweep, interval).unref();
  void sweep();
  return timer;
}

async function restoreLocked(root, backups, desired, church, source, steps = schemaMigrations) {
  if (typeof church !== "string" || !idPattern.test(church) || !path.isAbsolute(source))
    throw Error("Restore requires a church ID and an absolute backup path");
  const target = path.join(root, church + ".sqlite");
  const temp = path.join(root, "." + church + "-restore-" + randomUUID());
  let previous;
  try {
    const original = regular(target);
    const input = regular(source);
    if (!input || (original && input.dev === original.dev && input.ino === original.ino))
      throw Error("Invalid backup file");
    assertStandalone(source);
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temp, 0o600);
    const db = new DatabaseSync(temp);
    try {
      const meta = verify(db, church, steps);
      const target = requiredSteps(meta, steps, desired, { recovery: true });
      if (needsUpgrade(church, meta, desired, target)) {
        db.exec("BEGIN IMMEDIATE");
        upgradeInTransaction(db, church, meta, desired, target);
        db.exec("COMMIT");
      }
      if (db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
        throw Error("Restore could not be made standalone");
    } finally {
      db.close();
    }
    assertStandalone(temp);
    syncPath(temp);
    if (original) {
      previous = await snapshot(target, church, backups, "pre-restore", steps);
      if (process.env.STORE_S3_BUCKET) await upload(previous, church);
      const live = new DatabaseSync(target);
      try {
        if (live.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
          throw Error("Could not checkpoint the current database");
      } finally {
        live.close();
      }
    }
    assertStandalone(target);
    fs.renameSync(temp, target);
    syncPath(root);
    return previous;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function restore(root, backups, desired, church, source, steps = schemaMigrations) {
  const lock = lockStore(root);
  try {
    return await restoreLocked(root, backups, desired, church, source, steps);
  } finally {
    lock.close();
  }
}

function prepareViewInBackground(file, church, desired, temp) {
  return runInBackground("view", file, church, desired, null, temp, { readOnlyView: true });
}

function restoreInBackground(...args) {
  return runInBackground("restore", ...args);
}

if (!isMainThread && require.main === module) {
  const operations = { snapshot, restore: restoreLocked, view: prepareUpgrade };
  operations[workerData.operation](...workerData.args).then(
    (value) => parentPort.postMessage({ value }),
    (err) => parentPort.postMessage({ error: err.message }),
  );
} else if (require.main === module) {
  process.umask(0o077);
  const [op, church, source, ...extra] = process.argv.slice(2);
  try {
    if (op !== "restore" || !church || !source || extra.length)
      throw Error("Usage: node lifecycle.cjs restore CHURCH /absolute/backup.sqlite");
    const root = process.env.STORE_DIR || "/var/lib/church-store";
    const backups = process.env.STORE_BACKUPS || path.join(root, "backups");
    restore(root, backups, configuredLayout(process.env.STORE_LAYOUT), church, source).then(
      (previous) => console.log("Restored %s%s", church, previous ? ". Previous state saved at " + previous : ""),
      (err) => {
        console.error(err.message);
        process.exitCode = 1;
      },
    );
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  beginNewChurch,
  configuredLayout,
  createTables,
  currentManifest,
  idPattern,
  key,
  initializeSchema,
  schemaMigrations,
  targetSteps,
  indexPhase,
  lockStore,
  migrate,
  physical,
  physicalVersion,
  physicalVersionForSteps,
  pendingUpgrade,
  prepareUpgrade,
  prepareViewInBackground,
  releasedLayout,
  planUpgrade,
  quote,
  readManifest,
  restore,
  restoreInBackground,
  retainRolling,
  revision,
  scheduleBackups,
  snapshot,
  validateLayout,
  verify,
};
