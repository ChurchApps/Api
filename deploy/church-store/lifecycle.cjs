const { DatabaseSync, backup } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { upload, uploaded, receiptPath } = require("./s3-backup.cjs");

const idPattern = /^[a-zA-Z0-9_-]{11}$/;
const filenamePattern = /^([a-zA-Z0-9_-]{11})\.sqlite$/;
const offHostRefreshMs = 7 * 24 * 60 * 60 * 1000;
const backupPattern = /^\d{8}T\d{6}\.\d{3}Z-(periodic|pre-upgrade|pre-restore)-[a-f0-9-]+\.sqlite$/;
const duplicate = /^(campuses|settings|playlists)$/i;
const physical = (module, table) => (duplicate.test(table) ? module + "_" + table : table);
const key = (module, table) => physical(module, table).toLowerCase();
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

function createTable(t, church) {
  if (!t.columns.some((c) => c.name === "churchId")) throw Error("Missing church column");
  return (
    "CREATE TABLE " + quote(physical(t.module, t.name)) + " (" + t.columns.map((c) => column(c, church)).join(",") + ")"
  );
}

function createIndex(t, idx, i) {
  const name = physical(t.module, t.name);
  return (
    "CREATE " +
    (idx.unique ? "UNIQUE " : "") +
    "INDEX " +
    quote(name + "_idx" + i) +
    " ON " +
    quote(name) +
    " (" +
    idx.columns.map(quote).join(",") +
    ")"
  );
}

function createTables(db, church, layout) {
  for (const t of layout) {
    db.exec(createTable(t, church));
    for (const [i, idx] of t.indexes.entries()) db.exec(createIndex(t, idx, i));
  }
}

function readManifest(db, church) {
  const rows = db.prepare("SELECT church, layout FROM manifest").all();
  if (rows.length !== 1 || rows[0].church !== church) throw Error("Church mismatch");
  const layout = JSON.parse(rows[0].layout);
  return { layout, version: db.prepare("PRAGMA user_version").get().user_version };
}

function validateLayout(layout) {
  if (!Array.isArray(layout) || !layout.length) throw Error("Missing schema");
  const names = new Set();
  for (const t of layout) {
    quote(t.name);
    if (!/^(membership|attendance|content|doing|giving|messaging)$/.test(t.module))
      throw Error("Invalid schema module");
    const name = key(t.module, t.name);
    if (names.has(name) || name === "manifest" || name.startsWith("sqlite_")) throw Error("Invalid schema table");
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
    for (const idx of t.indexes) {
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
      db.prepare("SELECT 1 FROM " + quote(legacy) + " LIMIT 1").get()
    )
      throw Error("Legacy person fields need conversion");
  }
}

// SQLite's ADD COLUMN inserts a space after the comma in the stored CREATE text.
function schemaTokens(sql) {
  return JSON.stringify(sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|[^\s]/g));
}

function verify(db, church) {
  db.exec("PRAGMA trusted_schema=OFF");
  const { layout, version } = readManifest(db, church);
  validateLayout(layout);
  if (version < 0) throw Error("Invalid schema version");
  const actual = new Map(
    db
      .prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name != 'manifest'")
      .all()
      .map((entry) => [entry.name, entry.sql]),
  );
  for (const t of layout) {
    const name = physical(t.module, t.name);
    const expected = [
      [name, createTable(t, church)],
      ...t.indexes.map((index, i) => [name + "_idx" + i, createIndex(t, index, i)]),
    ];
    for (const [object, sql] of expected) {
      if (!actual.has(object) || schemaTokens(actual.get(object)) !== schemaTokens(sql))
        throw Error("Unexpected database schema: " + object);
      actual.delete(object);
    }
  }
  if (actual.size) throw Error("Unexpected database objects");
  const checks = db.prepare("PRAGMA integrity_check").all();
  if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw Error("Database integrity check failed");
  return { layout, version };
}

function applyUpgrade(db, church, meta, plan) {
  if (plan) {
    createTables(db, church, plan.additions);
    for (const { table, columns, indexes } of plan.alterations) {
      for (const c of columns)
        db.exec("ALTER TABLE " + quote(physical(table.module, table.name)) + " ADD COLUMN " + column(c, church));
      for (const [i, idx] of indexes.entries()) db.exec(createIndex(table, idx, table.indexes.length + i));
    }
    if (
      db.prepare("UPDATE manifest SET layout = ? WHERE church = ?").run(JSON.stringify(plan.layout), church).changes !==
      1
    )
      throw Error("Manifest update failed");
  }
  if (meta.version < 0 || meta.version >= 2 ** 31 - 1) throw Error("Invalid schema version");
  db.exec("PRAGMA user_version = " + (meta.version + 1));
  verify(db, church);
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

async function snapshot(target, church, backups, reason) {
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
      verify(check, church);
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
    fs.rmSync(temp, { force: true });
  }
}

function runInBackground(operation, ...args) {
  return new Promise((resolve, reject) => {
    const env =
      operation === "restore" && process.env.STORE_S3_BUCKET ? { STORE_S3_BUCKET: process.env.STORE_S3_BUCKET } : {};
    const worker = new Worker(__filename, { workerData: { operation, args }, execArgv: [], env });
    worker.once("message", ({ value, error }) => {
      if (error) reject(Error(error));
      else resolve(value);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(Error("SQLite maintenance worker exited before responding (" + code + ")")));
  });
}

async function migrate(target, church, desired, backups) {
  if (!regular(target)) throw Error("Missing database");
  const db = new DatabaseSync(target);
  try {
    let meta = readManifest(db, church);
    let plan = planUpgrade(church, meta.layout, desired);
    if (!plan && meta.version > 0) return false;
    // Reserve the write lock before taking the SQLite snapshot from a separate reader.
    db.exec("BEGIN IMMEDIATE");
    meta = verify(db, church);
    plan = planUpgrade(church, meta.layout, desired);
    if (!plan && meta.version > 0) return false;
    requireDataMigration(db, meta.layout, plan);
    const previous = await snapshot(target, church, backups, "pre-upgrade");
    if (process.env.STORE_S3_BUCKET) await upload(previous, church);
    applyUpgrade(db, church, meta, plan);
    db.exec("COMMIT");
    return true;
  } finally {
    db.close();
  }
}

function configuredLayout(file) {
  if (!file) return null;
  if (!path.isAbsolute(file)) throw Error("STORE_LAYOUT must be an absolute path");
  return validateLayout(JSON.parse(fs.readFileSync(file, "utf8")));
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

function revision(target) {
  // WAL commits can leave the main file's metadata untouched.
  return ["", "-wal", "-journal"]
    .map((suffix) => {
      const stat = fs.lstatSync(target + suffix, { bigint: true, throwIfNoEntry: false });
      if (!stat || (suffix && stat.size === 0n)) return "-";
      if (!stat.isFile()) throw Error("Unexpected SQLite file type");
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
    })
    .join(" ");
}

function scheduleBackups(root, backups, interval, keep, { paused = new Set(), inProgress = new Set() } = {}) {
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2 ** 31 - 1)
    throw Error("Invalid STORE_BACKUP_INTERVAL_MS");
  if (!Number.isSafeInteger(keep) || keep < 0) throw Error("Invalid STORE_BACKUP_KEEP");
  let active = false;
  const saved = new Map();
  const sweep = async () => {
    if (active) return;
    active = true;
    try {
      for (const file of fs.readdirSync(root, { withFileTypes: true })) {
        const church = filenamePattern.exec(file.name)?.[1];
        if (!church || !file.isFile() || paused.has(church)) continue;
        inProgress.add(church);
        try {
          const target = path.join(root, file.name);
          const before = revision(target);
          const last = saved.get(church);
          const offHost = Boolean(process.env.STORE_S3_BUCKET);
          if (last?.revision !== before || (offHost && Date.now() - last.time >= offHostRefreshMs)) {
            await runInBackground("snapshot", target, church, backups, "periodic");
            if (revision(target) === before) saved.set(church, { revision: before, time: Date.now() });
          } else if (!offHost) {
            continue;
          }

          const dir = path.join(backups, church);
          const snapshots = fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && backupPattern.test(entry.name))
            .map((entry) => entry.name)
            .sort();
          if (offHost) {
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
              if (offHost && !uploaded(file)) continue;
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

async function restoreLocked(root, backups, desired, church, source) {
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
      const meta = verify(db, church);
      if (desired) {
        const plan = planUpgrade(church, meta.layout, desired);
        if (plan || meta.version === 0) {
          db.exec("BEGIN IMMEDIATE");
          requireDataMigration(db, meta.layout, plan);
          applyUpgrade(db, church, meta, plan);
          db.exec("COMMIT");
        }
      }
      if (db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
        throw Error("Restore could not be made standalone");
    } finally {
      db.close();
    }
    assertStandalone(temp);
    syncPath(temp);
    if (original) {
      previous = await snapshot(target, church, backups, "pre-restore");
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

async function restore(root, backups, desired, church, source) {
  const lock = lockStore(root);
  try {
    return await restoreLocked(root, backups, desired, church, source);
  } finally {
    lock.close();
  }
}

function restoreInBackground(...args) {
  return runInBackground("restore", ...args);
}

if (!isMainThread && require.main === module) {
  const operations = { snapshot, restore: restoreLocked };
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
  configuredLayout,
  createTables,
  idPattern,
  key,
  lockStore,
  migrate,
  physical,
  planUpgrade,
  quote,
  readManifest,
  restore,
  restoreInBackground,
  scheduleBackups,
  snapshot,
  validateLayout,
  verify,
};
