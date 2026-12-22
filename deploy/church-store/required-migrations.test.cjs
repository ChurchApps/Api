const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const child = require("node:child_process");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const life = require("./lifecycle.cjs");

const id = "TST00000004";
const baseline = [{
  module: "membership", name: "people",
  columns: [
    { name: "id", kind: "char", pk: 1 }, { name: "churchId", kind: "char" },
    { name: "name", kind: "varchar", required: 1 }, { name: "visits", kind: "varchar" },
  ],
  indexes: [{ columns: ["churchId"] }, { columns: ["name"], unique: true }],
}];

const rename = {
  version: 4, name: "test_members_and_numeric_visits",
  layout(tables) {
    const t = tables.find(t => t.module === "membership" && t.name === "people");
    t.name = "members";
    t.columns.find(c => c.name === "name").name = "displayName";
    t.columns.find(c => c.name === "visits").kind = "int";
    t.indexes[1].columns = ["displayName"];
    return tables;
  },
  up({ db, layout, next, rebuildTable }) {
    // Reject lossy conversions explicitly. SQLite happily casts invalid text to 0.
    if (db.prepare("SELECT 1 FROM membership_people WHERE CAST(CAST(visits AS INTEGER) AS TEXT) <> visits").get())
      throw Error("Conversion would lose data");
    rebuildTable(layout[0], next[0], { displayName: '"name"', visits: 'CAST("visits" AS INTEGER)' });
  }
};
const backfill = {
  version: 5, name: "test_increment_once",
  up({ db }) { db.exec("UPDATE membership_members SET visits=visits+1"); }
};
const future = [...life.schemaMigrations, rename, backfill];
const desired = life.releasedLayout(baseline, future);

function database(file, fn) {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function create(file, steps, layout) {
  database(file, db => {
    life.beginNewChurch(db);
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES(?, ?)").run(id, JSON.stringify(layout));
    life.createTables(db, id, layout, life.physicalVersionForSteps(steps));
    life.initializeSchema(db, steps);
    db.exec("COMMIT");
  });
}

function fixture(t, version = 2) {
  const root = fs.mkdtempSync(join(tmpdir(), "required-"));
  const file = join(root, id + ".sqlite");
  const backups = join(root, "backups");
  const temp = join(root, "staged");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  create(file, future.slice(0, version), baseline);
  database(file, db => db.prepare("INSERT INTO " + life.physical("membership", "people", version) + " VALUES(?, ?, ?, ?)").run("a", id, "Alex", "40"));
  const prepare = (options = {}) => life.prepareUpgrade(file, id, desired, backups, temp, { steps: future, ...options });
  return { file, temp, backups, root, prepare };
}

function check(file, physicalVersion) {
  database(file, db => {
    const meta = life.verify(db, id, future);
    assert.equal(meta.version, 5);
    assert.equal(meta.physicalVersion, physicalVersion);
    assert.deepEqual(meta.layout, desired);
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    assert.equal(life.pendingUpgrade(db, id, desired, { steps: future }), false);
    assert.equal(life.pendingUpgrade(db, id, desired, { steps: future, indexes: true }), physicalVersion === 2);
    const row = db.prepare("SELECT * FROM membership_members").get();
    assert.deepEqual({ ...row }, { id: "a", churchId: id, displayName: "Alex", visits: 41 });
    assert.throws(() => db.prepare("UPDATE membership_members SET churchId=?").run(id.toLowerCase()), /CHECK constraint/);
    assert.throws(() => db.prepare("INSERT INTO membership_members VALUES('b',?,'Alex',0)").run(id), /UNIQUE constraint/);
    const log = db.prepare("SELECT version,name,appliedAt FROM schema_migrations ORDER BY version").all();
    assert.equal(log.length, 5);
    assert.equal(log[2].name, future[2].name + (physicalVersion === 2 ? "_deferred" : ""));
    assert.ok(log.every(r => r.appliedAt));
    assert.throws(() => life.verify(db, id), /newer/);
  });
  for (const sidecar of ["-wal", "-shm", "-journal"]) assert.equal(fs.existsSync(file + sidecar), false);
}

for (const version of [2, 3]) {
  test("v" + version + " applies a rename, type change and one-time data fix without forcing index maintenance", async t => {
    const { file, root, backups, temp, prepare } = fixture(t, version);
    assert.equal(database(file, db => life.pendingUpgrade(db, id, desired, { steps: future })), true);
    const staged = await prepare();
    assert.deepEqual(staged, { changed: true, version: 5, physicalVersion: version });
    check(temp, version);
    assert.equal(database(file, db => life.verify(db, id).version), version);
    const saved = fs.readdirSync(join(backups, id));
    assert.equal(saved.length, 1);
    const prior = join(backups, id, saved[0]);
    assert.equal(database(prior, db => life.verify(db, id).version), version);
    fs.renameSync(temp, file);
    assert.equal((await prepare()).changed, false);
    assert.equal(fs.existsSync(temp), false);
    check(file, version);

    const fresh = join(root, "new");
    create(fresh, life.targetSteps(version, "", future), desired);
    const schema = file => database(file, db => db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all());
    assert.deepEqual(schema(file), schema(fresh));

    const restored = join(root, "restored");
    fs.mkdirSync(restored);
    await life.restore(restored, backups, desired, id, prior, future);
    check(join(restored, id + ".sqlite"), version);
    assert.equal(database(prior, db => life.verify(db, id).version), version);
    if (version === 2) {
      assert.equal((await prepare({ indexes: true })).changed, true);
      check(temp, 3);
      check(file, 2);
    }
  });
}

test("only the verified v3 deferral may occupy the v3 ledger position in a required release", async t => {
  const { temp, prepare } = fixture(t);
  await prepare();
  database(temp, db => {
    for (const sql of ["DELETE FROM schema_migrations WHERE version=3",
      "UPDATE schema_migrations SET name='modified' WHERE version=3",
      "UPDATE schema_migrations SET name='" + future[2].name + "' WHERE version=3",
      "PRAGMA user_version=6"]) {
      db.exec("BEGIN;" + sql);
      assert.throws(() => life.verify(db, id, future), /migration history|Unexpected database|newer/);
      db.exec("ROLLBACK");
    }
  });
});

test("required work is rollback-safe for data conversion, transaction control, and incompatible releases", async t => {
  for (const step of [
    { up({ db }) { db.exec("UPDATE membership_members SET visits=0"); throw Error("stopped"); } },
    { up({ db }) { db.exec("COMMIT"); } },
    { up({ db }) { db.exec("DROP TABLE membership_members"); } },
    { async up() {} }
  ]) {
    const { file, backups } = fixture(t);
    const bad = [...future.slice(0, 4), { ...backfill, ...step }];
    await assert.rejects(life.migrate(file, id, desired, backups, bad));
    database(file, db => {
      assert.equal(life.verify(db, id).version, 2);
      assert.equal(db.prepare("SELECT visits FROM membership_people").get().visits, "40");
    });
  }
  const { file, temp, prepare } = fixture(t);
  database(file, db => db.exec("UPDATE membership_people SET visits='bad'"));
  await assert.rejects(prepare(), /lose data/);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(database(file, db => db.prepare("SELECT visits FROM membership_people").get().visits), "bad");
});

test("a WAL writer stays available, and a stale preparation cannot upload or promote its work", async t => {
  const { file, temp, backups, prepare } = fixture(t);
  const writer = new DatabaseSync(file);
  t.after(() => writer.close());
  writer.exec("PRAGMA journal_mode=WAL");
  let checks = 0;
  const result = await prepare({ current() {
    if (++checks === 3) {
      writer.exec("BEGIN IMMEDIATE; UPDATE membership_people SET visits='42'; COMMIT");
      return false;
    }
    return true;
  } });
  assert.deepEqual(result, { changed: false, stale: true });
  assert.equal(fs.existsSync(temp), false);
  assert.deepEqual(fs.readdirSync(backups), []);
  assert.equal(writer.prepare("SELECT visits FROM membership_people").get().visits, "42");
});

test("read-only view is disposable and confirmed off-host protection is mandatory for live promotion", async t => {
  const { file, temp, backups, prepare } = fixture(t);
  const before = process.env.STORE_S3_BUCKET;
  t.after(() => {
    if (before === undefined) delete process.env.STORE_S3_BUCKET;
    else process.env.STORE_S3_BUCKET = before;
  });
  process.env.STORE_S3_BUCKET = "test";
  let puts = 0;
  t.mock.method(child, "execFile", (_exe, args, _opts, done) => {
    puts++;
    done(null, JSON.stringify({ ChecksumSHA256: puts === 1 ? "bad" : args[args.indexOf("--checksum-sha256") + 1] }));
  });
  await prepare({ readOnlyView: true });
  assert.equal(puts, 0);
  assert.equal(fs.existsSync(backups), false);
  check(temp, 2);
  fs.unlinkSync(temp);
  await assert.rejects(prepare(), /checksum/);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(database(file, db => life.verify(db, id).version), 2);
  await prepare();
  assert.equal(puts, 2);
  check(temp, 2);
});

test("a shipped release upgrades active, archived-view and restored files using the immutable registration baseline", async t => {
  const { file, root, backups } = fixture(t);
  // Package actual worker code with synthetic v4/v5 steps in an isolated folder.
  // Threads load those same steps from disk without application callbacks.
  const format = step => "{version:" + step.version + ",name:" + JSON.stringify(step.name) + "," +
    [step.layout, step.up].filter(Boolean).map(fn => fn.toString()).join(",") + "}";
  const code = fs.readFileSync(join(__dirname, "lifecycle.cjs"), "utf8")
    .replace("const indexPhase =", "schemaMigrations.push(" + [rename, backfill].map(format).join(",") + ");\nconst indexPhase =");
  fs.writeFileSync(join(root, "lifecycle.cjs"), code);
  for (const filename of ["archive.cjs", "s3-backup.cjs", "store.cjs", "automatic.cjs"])
    fs.copyFileSync(join(__dirname, filename), join(root, filename));
  const release = require(join(root, "lifecycle.cjs"));
  const { coldStorage } = require(join(root, "archive.cjs"));
  const config = join(root, "baseline.json");
  fs.writeFileSync(config, JSON.stringify(baseline));
  const next = release.configuredLayout(config);
  assert.deepEqual(next, desired);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)), baseline);

  const remote = join(root, "prior");
  fs.copyFileSync(file, remote);
  assert.equal(await release.migrate(file, id, next, backups), true);
  assert.equal(await release.migrate(file, id, next, backups), false);
  check(file, 2);
  database(file, db => assert.equal(release.currentManifest(db, id, next, JSON.stringify(next)).physicalVersion, 2));
  const fresh = join(root, "fresh");
  const steps = release.targetSteps(0, id);
  create(fresh, steps, next);
  database(fresh, db => assert.equal(release.verify(db, id).version, 5));

  // Demo sends its immutable directoryLayouts v1 projection. Production
  // registration instead uses the already-derived in-process target.
  for (const stage of ["demo", "production"]) {
    const created = stage === "demo" ? "TST00000005" : "TST00000006";
    const call = child.spawnSync(process.execPath, ["-e", `
      const {execute} = require("./store.cjs");
      const {readFileSync} = require("node:fs");
      const assert = require("node:assert/strict");
      const payload = { op: "create", church: process.env.CHURCH };
      if (process.env.STORE_BACKUP_STAGE === "demo") payload.layout = JSON.parse(readFileSync(process.env.STORE_LAYOUT));
      (async () => {
        assert.equal((await execute(payload, true)).schemaVersion, 5);
        await assert.rejects(execute(payload, true));
        const q = { op:"query", church:payload.church, module:"membership", args:[],
          sql:"SELECT displayName, visits FROM members" };
        assert.deepEqual((await execute(q, true)).rows, []);
        if (payload.layout) {
          payload.layout[0].columns.push({ name:"forbidden", kind:"char" });
          await assert.rejects(execute({...payload, church:"TST00000007"}, true));
        }
      })().catch(e => {console.error(e); process.exitCode=1;});
    `], { cwd: root, encoding: "utf8", env: { STORE_LAYOUT: config, STORE_DIR: root, CHURCH: created,
      STORE_BACKUP_STAGE: stage, STORE_CANONICAL_CREATE: String(stage === "production"),
      STORE_INDEX_PHASE: stage === "demo" ? "all" : "pause" } });
    assert.equal(call.status, 0, call.stderr);
    database(join(root, created + ".sqlite"), db => {
      const meta = release.verify(db, created);
      assert.equal(meta.version, 5);
      assert.equal(meta.physicalVersion, stage === "demo" ? 3 : 2);
      assert.deepEqual(meta.layout, desired);
    });
  }

  const archived = join(root, "archive");
  fs.mkdirSync(archived);
  const bucket = require(join(root, "s3-backup.cjs"));
  const digest = await bucket.snapshotDigest(remote);
  const marker = join(archived, id + ".cold");
  const receipt = JSON.stringify({ church: id, token: "test", digest });
  fs.writeFileSync(marker, receipt);
  const cold = coldStorage(archived, backups, next, {
    async fetchArchive(destination, church, expected) {
      assert.equal(church, id);
      assert.equal(expected, digest);
      fs.copyFileSync(remote, destination);
    }
  });
  const view = await cold.view(id);
  check(view, 2);
  assert.equal(fs.readFileSync(marker, "utf8"), receipt);
  assert.equal(await bucket.snapshotDigest(remote), digest);
  assert.equal(fs.existsSync(join(archived, id + ".sqlite")), false);
  await cold.reactivate(id, "test", digest);
  check(join(archived, id + ".sqlite"), 2);
  assert.equal(await bucket.snapshotDigest(remote), digest);
  assert.equal(fs.existsSync(view), false);
});

for (const marked of [true, false]) {
  test((marked ? "ledger v1" : "unmarked demo") + " reconciles verified physical names on a private copy and during restore", async t => {
    const { file, root, backups, temp, prepare } = fixture(t, 1);
    if (!marked) database(file, db => db.exec("DROP TABLE schema_migrations; PRAGMA application_id=0; PRAGMA user_version=71"));
    const original = fs.readFileSync(file);
    database(file, db => {
      assert.equal(life.verify(db, id).physicalVersion, 1);
      assert.equal(life.pendingUpgrade(db, id, baseline, { indexes: true }), true);
    });
    await assert.rejects(life.migrate(file, id, baseline, backups), /baseline/);
    const staged = await life.prepareUpgrade(file, id, baseline, backups, temp, { indexes: true });
    assert.equal(staged.version, 3);
    database(temp, db => {
      assert.equal(life.verify(db, id).physicalVersion, 3);
      assert.equal(db.prepare("SELECT name FROM membership_people").get().name, "Alex");
    });
    fs.unlinkSync(temp);
    const restored = join(root, "new-volume");
    fs.mkdirSync(restored);
    await life.restore(restored, backups, baseline, id, file);
    database(join(restored, id + ".sqlite"), db => {
      assert.equal(life.verify(db, id).version, 2);
      assert.equal(db.prepare("SELECT visits FROM membership_people").get().visits, "40");
    });
    await prepare();
    check(temp, 2);
    assert.deepEqual(fs.readFileSync(file), original);
  });
}

test("older files with foreign rows, unknown schema objects or no approved target cannot be normalized", async t => {
  for (const statement of [
    "CREATE TRIGGER unexpected AFTER INSERT ON people BEGIN SELECT 1; END",
    "UPDATE manifest SET church='TST00000005'",
    "PRAGMA ignore_check_constraints=ON; UPDATE people SET churchId='wrong'",
    "DROP INDEX people_idx1"
  ]) {
    const { file, root, backups, temp } = fixture(t, 1);
    database(file, db => db.exec(statement));
    const original = fs.readFileSync(file);
    await assert.rejects(life.prepareUpgrade(file, id, baseline, backups, temp, { indexes: true }));
    assert.equal(fs.existsSync(temp), false);
    const restore = join(root, "other");
    fs.mkdirSync(restore);
    await assert.rejects(life.restore(restore, backups, baseline, id, file));
    assert.equal(fs.existsSync(join(restore, id + ".sqlite")), false);
    assert.deepEqual(fs.readFileSync(file), original);
  }
  const { file, temp, backups } = fixture(t, 1);
  await assert.rejects(life.prepareUpgrade(file, id, null, backups, temp, { indexes: true }), /baseline/);
});

test("only live preparations refresh changed rolling keys and retries retain a single verified local copy", async t => {
  const { file, root, temp, backups, prepare } = fixture(t);
  const env = { STORE_S3_BUCKET: "operational", STORE_ROLLING_BUCKET: "rolling", STORE_BACKUP_STAGE: "production" };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  const keys = [];
  let valid = false;
  let stillCurrent = true;
  const current = "production/churches/" + id + ".sqlite";
  const weekly = "production/weekly/" + id + ".sqlite";
  const biweekly = "production/biweekly/" + id + ".sqlite";
  let denied = false;
  t.mock.method(console, "error", () => {});
  t.mock.method(child, "execFile", (_exe, args, _opts, done) => {
    assert.equal(args[args.indexOf("--bucket") + 1], "rolling");
    if (args[1] === "head-object") return done(null, JSON.stringify({ ETag: "etag", ChecksumSHA256: "old" }));
    if (args[1] === "copy-object") {
      if (denied) return done(Error("An error occurred (AccessDenied) when calling the CopyObject operation"));
      assert.equal(args[args.indexOf("--copy-source") + 1], "rolling/" + weekly);
      keys.push(args[args.indexOf("--key") + 1]);
      return done(null, JSON.stringify({ CopyObjectResult: { ChecksumSHA256: "old" } }));
    }
    keys.push(args[args.indexOf("--key") + 1]);
    done(null, JSON.stringify({ ChecksumSHA256: valid ? args[args.indexOf("--checksum-sha256") + 1] : "invalid" }));
  });
  const copies = () => fs.readdirSync(join(backups, id)).filter(name => name.includes("-pre-upgrade-"));
  await assert.rejects(prepare({ indexes: true }), /checksum/);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(copies().length, 0);
  assert.deepEqual(keys, [current]);
  valid = true;
  await prepare({ indexes: true });
  check(temp, 3);
  assert.deepEqual(keys, [current, current, weekly]);
  assert.equal(copies().length, 1);
  fs.unlinkSync(temp);
  await prepare({ indexes: true });
  assert.equal(copies().length, 1);
  assert.equal(keys.length, 3);
  fs.unlinkSync(temp);
  database(file, db => db.exec("UPDATE membership_people SET visits='50'"));
  await prepare({ indexes: true, current() {
    if (keys.length > 3) stillCurrent = false;
    return stillCurrent;
  } });
  assert.equal(fs.existsSync(temp), false);
  assert.equal(copies().length, 1);
  assert.deepEqual(keys, [current, current, weekly, current]);
  const oldBackup = join(backups, id, copies()[0]);
  const replacement = join(root, "restore");
  fs.mkdirSync(replacement);
  await life.restore(replacement, backups, desired, id, oldBackup, future);
  await prepare({ readOnlyView: true });
  assert.equal(keys.length, 4);
  assert.equal(copies().length, 1);
  fs.unlinkSync(temp);
  const receipt = join(backups, id, ".rolling.json");
  const saved = JSON.parse(fs.readFileSync(receipt));
  saved.weekly.uploadedAt = new Date(0).toISOString();
  fs.writeFileSync(receipt, JSON.stringify(saved));
  // A failed move must not strand the church. Its current key already protects
  // the upgrade, and the old weekly copy stays for the next sweep to move.
  denied = true;
  assert.equal((await prepare({ indexes: true })).changed, true);
  assert.deepEqual(keys, [current, current, weekly, current]);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt)), saved);
  fs.unlinkSync(temp);
  denied = false;
  await prepare({ indexes: true });
  assert.deepEqual(keys, [current, current, weekly, current, biweekly, weekly]);
  const rotated = JSON.parse(fs.readFileSync(receipt));
  assert.deepEqual(rotated.biweekly, saved.weekly);
  assert.notEqual(rotated.weekly.uploadedAt, saved.weekly.uploadedAt);
  assert.equal(copies().length, 2);
  assert.ok(fs.existsSync(oldBackup));
});
