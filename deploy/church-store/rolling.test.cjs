const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { createTables, scheduleBackups, snapshot, revision } = require("./lifecycle.cjs");
const { unpackRolling, upload } = require("./s3-backup.cjs");

const a = "LAB00000001";
const b = "LAB00000002";
const week = 7 * 24 * 60 * 60 * 1000;
const periodic = (church) => "demo/churches/" + church + ".sqlite";
const weekly = (church) => "demo/weekly/" + church + ".sqlite";
const layout = [
  {
    module: "attendance",
    name: "campuses",
    columns: [
      { name: "id", kind: "varchar", pk: true },
      { name: "churchId", kind: "varchar" },
    ],
    indexes: [],
  },
];

async function until(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("Timed out waiting for rolling backup");
}

function fixture(t, pilot, second = b) {
  const root = fs.mkdtempSync("/tmp/church-rolling-");
  const backups = path.join(root, "backups");
  const env = {
    STORE_ROLLING_BUCKET: "rolling-backup-test",
    STORE_S3_BUCKET: "operational-backup-test",
    STORE_BACKUP_STAGE: "demo",
    STORE_SINGLE_PILOT: pilot,
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const filename = (church) => path.join(root, church + ".sqlite");
  const open = (church) => {
    const db = new DatabaseSync(filename(church));
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?, ?)").run(church, JSON.stringify(layout));
    createTables(db, church, layout);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    return db;
  };
  const db = open(a);
  open(second).close();
  let date = Date.now();
  t.mock.method(Date, "now", () => date);

  const calls = [];
  const inProgress = new Set();
  let timer;
  let respond;
  const start = (keep = 2) => {
    timer = scheduleBackups(root, backups, 40, keep, { inProgress });
  };
  const stop = async () => {
    clearInterval(timer);
    await until(() => !inProgress.size);
  };
  t.after(async () => {
    await stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  t.mock.method(childProcess, "execFile", (command, args, _options, done) => {
    assert.equal(command, "/usr/bin/aws");
    assert.deepEqual(args.slice(0, 2), ["s3api", "put-object"]);
    const option = (name) => args[args.indexOf(name) + 1];
    const key = option("--key");
    const bucket = option("--bucket");
    const file = option("--body");
    const bytes = fs.readFileSync(file);
    const rolling = bucket === "rolling-backup-test";
    if (rolling) {
      assert(args.includes("--content-type=application/gzip"));
      assert(args.includes("--content-disposition=attachment; filename=" + path.basename(key) + ".gz"));
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } else assert(!args.includes("--content-type=application/gzip"));
    const copy = new DatabaseSync(":memory:");
    const raw = rolling ? require("node:zlib").gunzipSync(bytes) : bytes;
    copy.deserialize(raw);
    const rows = copy.prepare("SELECT id FROM attendance_campuses ORDER BY id").all().map((row) => row.id);
    copy.close();
    const hash = createHash("sha256").update(bytes).digest();
    const sha256 = hash.toString("hex");
    const checksum = hash.toString("base64");
    assert.ok(["rolling-backup-test", "operational-backup-test"].includes(bucket));
    assert.equal(args.includes("--if-none-match=*"), bucket === "operational-backup-test");
    assert.ok(args.includes("--server-side-encryption=AES256"));
    assert.ok(args.includes("--checksum-algorithm=SHA256"));
    assert.equal(option("--checksum-sha256"), checksum);
    const call = { key, bucket, rows, sha256, bytes, raw };
    calls.push(call);
    done(null, JSON.stringify({ ChecksumSHA256: respond?.(call) ?? checksum }));
  });

  const list = (church) =>
    fs
      .readdirSync(path.join(backups, church))
      .filter((name) => !name.startsWith(".") && name.includes("-periodic-"))
      .sort();
  const receipt = (church) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(backups, church, ".rolling.json"), "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  };
  return {
    backups,
    filename,
    receipt,
    list,
    calls,
    start,
    stop,
    advance: (ms) => (date += ms),
    insert: (row) => db.prepare("INSERT INTO attendance_campuses VALUES (?, ?)").run(row, a),
    respond: (callback) => (respond = callback),
  };
}

test("rolling sweeps seed both keys, upload WAL changes, deduplicate restarts, and catch up a missed week", async (t) => {
  const store = fixture(t);
  const historical = await snapshot(store.filename(a), a, store.backups, "pre-upgrade");
  store.start();
  await until(() => store.receipt(a)?.weekly && store.receipt(b)?.weekly);
  assert.deepEqual(store.calls.map((call) => call.key).sort(), [periodic(a), weekly(a), periodic(b), weekly(b)].sort());
  const seed = store.receipt(a);
  assert.equal(seed.bucket, "rolling-backup-test");
  assert.equal(seed.stage, "demo");
  assert.equal(seed.weekly.sha256, seed.current.sha256);

  await upload(historical, a);
  assert.equal(store.calls.at(-1).bucket, "operational-backup-test");
  const main = fs.statSync(store.filename(a), { bigint: true }).mtimeNs;
  store.insert("wal-only");
  await until(() => store.receipt(a)?.current && store.receipt(a).current.sha256 !== seed.current.sha256);
  await store.stop();
  assert.equal(fs.statSync(store.filename(a), { bigint: true }).mtimeNs, main);
  assert.deepEqual(store.calls.at(-1).rows, ["wal-only"]);
  const changed = store.receipt(a);
  assert.deepEqual(changed.weekly, seed.weekly);

  const last = store.list(b).at(-1);
  store.start();
  await until(() => store.list(b).at(-1) !== last);
  await store.stop();
  assert.equal(store.calls.length, 6);
  assert.deepEqual(store.receipt(a), changed);
  assert.equal(store.list(a).length, 2);

  store.advance(week + 24 * 60 * 60 * 1000);
  store.start();
  await until(() =>
    [a, b].every((church) => {
      const uploadedAt = store.receipt(church)?.weekly?.uploadedAt;
      return uploadedAt && uploadedAt !== seed.weekly.uploadedAt;
    }),
  );
  await store.stop();
  assert.deepEqual(store.calls.slice(6).map((call) => call.key).sort(), [weekly(a), weekly(b)].sort());
  assert.equal(store.receipt(a).weekly.sha256, changed.current.sha256);
  assert.deepEqual(store.receipt(a).current, changed.current);
});

test("checksum and receipt failures retry current and weekly independently with fresh snapshots", async (t) => {
  const store = fixture(t, a);
  t.mock.method(console, "error", () => {});
  store.start();
  await until(() => store.receipt(a)?.weekly);
  await store.stop();
  assert.equal(store.receipt(b), undefined);
  const seed = store.receipt(a);

  store.advance(week + 1);
  store.insert("first");
  store.respond(({ key }) => (key === periodic(a) ? "invalid-checksum" : undefined));
  store.start();
  await until(() => store.receipt(a)?.weekly?.sha256 && store.receipt(a).weekly.sha256 !== seed.weekly.sha256);
  await store.stop();
  assert.equal(store.receipt(a).current, undefined);
  const recoveredWeekly = store.receipt(a).weekly;
  const failures = store.calls.length;

  store.insert("second");
  store.respond(undefined);
  store.start();
  await until(() => store.receipt(a)?.current);
  await store.stop();
  assert.deepEqual(store.calls.slice(failures).map(({ key, rows }) => ({ key, rows })), [
    { key: periodic(a), rows: ["first", "second"] },
  ]);
  assert.deepEqual(store.receipt(a).weekly, recoveredWeekly);

  store.advance(week + 1);
  store.insert("third");
  const originalWrite = fs.writeFileSync;
  const write = t.mock.method(fs, "writeFileSync", (file, data, options) => {
    if (file.includes(".rolling.json.") && JSON.parse(data).weekly?.uploadedAt === new Date(Date.now()).toISOString())
      throw Object.assign(Error("No space left on device"), { code: "ENOSPC" });
    return originalWrite(file, data, options);
  });
  store.start();
  await until(() => store.calls.some(({ key, rows }) => key === weekly(a) && rows.includes("third")));
  await store.stop();
  assert.equal(store.receipt(a).weekly, undefined);
  const recoveredCurrent = store.receipt(a).current;
  write.mock.restore();
  const attempts = store.calls.length;

  store.start();
  await until(() => store.receipt(a)?.weekly);
  await store.stop();
  assert.deepEqual(store.calls.slice(attempts).map((call) => call.key), [weekly(a)]);
  assert.deepEqual(store.receipt(a).current, recoveredCurrent);
  assert.equal(store.receipt(a).weekly.sha256, recoveredCurrent.sha256);
});

test("download checks the gzip object and restores the original SQLite bytes, including WAL commits", async (t) => {
  const store = fixture(t, a);
  store.insert("before");
  store.start();
  await until(() => store.receipt(a)?.weekly);
  store.insert("after");
  await until(() => store.calls.length === 3);
  await store.stop();
  const dir = path.join(store.backups, a);
  const output = path.join(dir, "restore.sqlite");
  const digest = (bytes) => createHash("sha256").update(bytes).digest("base64");
  for (const [slot, i] of [["weekly", 1], ["current", 2]]) {
    const { bytes, raw } = store.calls[i];
    assert(bytes.length < raw.length);
    assert.equal(store.receipt(a)[slot].sha256, createHash("sha256").update(raw).digest("hex"));
    await unpackRolling(output, bytes, digest(bytes));
    assert.deepEqual(fs.readFileSync(output), raw);
    assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  }
  const { bytes, raw } = store.calls[2];
  await assert.rejects(unpackRolling(output, bytes, digest(raw)), /checksum mismatch/);
  for (const bad of [raw, bytes.subarray(0, -1)]) await assert.rejects(unpackRolling(output, bad, digest(bad)));
  assert.deepEqual(fs.readFileSync(output), raw);
  assert(!fs.readdirSync(dir).some((name) => name.endsWith(".gz") || name.startsWith("restore.sqlite.")));
});

test("a verified import skips its first copy but a WAL-only write reactivates backups", async (t) => {
  const store = fixture(t);
  const dir = path.join(store.backups, a);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = {
    sha256: createHash("sha256").update(fs.readFileSync(store.filename(a))).digest("hex"),
    uploadedAt: new Date(Date.now()).toISOString(),
  };
  fs.writeFileSync(
    path.join(dir, ".rolling.json"),
    JSON.stringify({
      bucket: "rolling-backup-test",
      stage: "demo",
      current: { ...stamp, revision: revision(store.filename(a)) },
      weekly: stamp,
    }),
  );
  store.start();
  await until(() => store.receipt(b)?.weekly);
  assert.equal(store.list(a).length, 0);
  store.insert("after-import");
  await until(() => store.receipt(a)?.current && store.receipt(a).current.sha256 !== stamp.sha256);
  await store.stop();
  assert.deepEqual(store.receipt(a).weekly, stamp);
  assert.deepEqual(store.calls.filter((c) => c.key === periodic(a)).map((c) => c.rows), [["after-import"]]);
});

for (const id of ["1", "12", "123"]) {
  test("legacy numeric files receive both rolling backups at their original ID length " + id.length, async (t) => {
    const store = fixture(t, undefined, id);
    store.start();
    await until(() => store.receipt(id)?.weekly);
    await store.stop();
    assert.equal(store.receipt(id).current.sha256, store.receipt(id).weekly.sha256);
    assert.deepEqual(store.calls.filter(c => c.key.endsWith("/" + id + ".sqlite")).map(c => c.key), [periodic(id),weekly(id)]);
  });
}

test("keep one removes confirmed, superseded local copies only after both uploads have succeeded", async (t) => {
  const store = fixture(t, a);
  store.start(1);
  await until(() => store.receipt(a)?.weekly);
  const first = store.list(a)[0];
  store.insert("two");
  await until(() => store.list(a).length === 1 && store.list(a)[0] !== first);
  const second = store.list(a)[0];
  store.insert("three");
  await until(() => store.list(a).length === 1 && store.list(a)[0] !== second);
  const third = store.list(a)[0];
  store.respond(() => "bad");
  store.insert("four");
  await until(() => store.list(a).length === 2 && !store.receipt(a)?.current);
  await store.stop();
  assert(store.list(a).includes(third));
  assert.equal(store.list(a).length, 2);
  assert(store.receipt(a).weekly);
});
