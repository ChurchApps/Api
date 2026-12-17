const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { DatabaseSync } = require("node:sqlite");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const scenarios = {
  lazy: "startup, timers, failed queries and current files cannot queue upgrades; direct accesses coalesce",
  upgrade: "accessed v2 upgrades off-thread, reopens cached WAL data and queues writes during atomic publication",
  busy: "ordinary writes during preparation discard the stale candidate without blocking",
  external: "a separate WAL commit invalidates the prepared generation",
  reserved: "backups, transactions, frozen files stay untouched",
  retry: "a previously deferred church catches up during a later quiet interval",
  dedicated: "an enabled dedicated worker never considers a second file",
  requiredFailure: "consecutive required failures raise and then clear aggregate alerts",
  required: "mandatory additive changes finish before a query even with index catch-up paused",
  fault: "a failed preparation leaves live data available and does not stop the next candidate",
  interruption: "worker exit before publish releases waiting traffic and leaves the original intact",
};

if (!process.argv[2]) {
  for (const [scenario, name] of Object.entries(scenarios)) test(name, t => {
    const dir = fs.mkdtempDisposableSync(join(tmpdir(), "sqlite-auto-test-"));
    t.after(() => dir.remove());
    const result = spawnSync(process.execPath, [__filename, scenario], {
      env: { STORE_DIR: dir.path, STORE_LAYOUT: require.resolve("../../tools/shared-trial/tenants-v1.json"),
        STORE_INDEX_PHASE: scenario.startsWith("required") ? "pause" : "all", STORE_UPGRADE_INTERVAL_MS: "50",
        STORE_UPGRADE_IDLE_MS: "5", STORE_UPGRADE_START_MS: "100" },
      encoding: "utf8", timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /AUTO000|\.sqlite|sqlite-auto-test-/);
  });
} else {
  exercise(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
}

async function exercise(scenario) {
  if (scenario === "dedicated") process.env.STORE_SINGLE_PILOT = "AUTO0000001";
  const root = process.env.STORE_DIR;
  const layout = require(process.env.STORE_LAYOUT);
  const a = "AUTO0000001", b = "AUTO0000002", c = "AUTO0000003", d = "AUTO0000004";
  const life = require("./lifecycle.cjs");
  const path = church => join(root, church + ".sqlite");
  const open = (file, fn) => {
    const db = new DatabaseSync(file);
    try { return fn(db); } finally { db.close(); }
  };
  function create(church, version = 2, schema = layout) {
    open(path(church), db => {
      life.beginNewChurch(db);
      db.exec("CREATE TABLE manifest(church TEXT PRIMARY KEY,layout TEXT NOT NULL)");
      db.prepare("INSERT INTO manifest VALUES(?,?)").run(church, JSON.stringify(schema));
      life.createTables(db, church, schema, version);
      life.initializeSchema(db, life.schemaMigrations.slice(0, version));
      db.prepare("INSERT INTO membership_people(id,churchId,lastName) VALUES('id',?,?)").run(church, "山田");
      db.exec("COMMIT; PRAGMA journal_mode=WAL");
    });
    fs.chmodSync(path(church), 0o600);
  }
  const inspect = (church, file = path(church)) => open(file, db => life.verify(db, church));

  // Coordinate with real worker messages at exact race boundaries. No hooks
  // or test conditions in the shipped service. Keep backup state controllable.
  let backup, started = 0, waiting, checked, protocol;
  life.scheduleBackups = (_root, _backups, _interval, _keep, state) => { backup = state; };
  const threads = require("node:worker_threads");
  threads.Worker = class extends threads.Worker {
    constructor(file, options) {
      super(file, options);
      assert(file.endsWith("/automatic.cjs"));
      assert.deepEqual(options.execArgv, []);
      assert.equal(options.env.STORE_DIR, undefined);
      started++;
      this.on("message", message => {
        if (message !== "ready" || options.workerData.church !== a || checked) return;
        checked = true;
        assert.equal(backup.paused.has(a), true);
        if (scenario === "upgrade") {
          // Reproduce the metadata-only WAL ctime refresh SQLite performs
          // when a root-owned installer opens another connection.
          const wal = path(a) + "-wal";
          const before = life.revision(path(a));
          const guarded = () => life.revision(path(a), { guardedUpgrade: true });
          const previous = guarded();
          fs.chmodSync(wal, fs.statSync(wal).mode & 0o777);
          assert.notEqual(life.revision(path(a)), before);
          assert.equal(guarded(), previous);
        }
        if (scenario === "busy" || scenario === "retry") waiting = write(a, "changed");
        if (scenario === "external") open(path(a), db => db.exec("UPDATE membership_people SET lastName='changed'"));
      });
    }
    postMessage(message) {
      protocol = message;
      if (["upgrade", "interruption"].includes(scenario)) {
        waiting = write(a, "changed");
        assert.equal(backup.paused.has(a), true);
      }
      if (scenario === "interruption") void this.terminate();
      else super.postMessage(message);
    }
  };

  const { execute, startMaintenance } = require("./store.cjs");
  const status = async () => (await execute({ op: "health" })).schemaMaintenance;
  const query = (church, sql, args, tx) => execute({ op: "query", interactive: true, church, module: "membership", sql, args, tx });
  const read = async church => (await query(church, "select lastName from people where id=?", ["id"])).rows[0].lastName;
  const write = (church, value, tx) => query(church, "update people set lastName=? where id=?", [value, "id"], tx);
  const waitFor = async condition => {
    for (let i = 0; i < 1500; i++) {
      if (condition(await status())) return;
      await delay(5);
    }
    assert.fail(JSON.stringify(await status()));
  };
  assert.equal((await status()).enabled, false);
  if (scenario === "lazy") {
    create(a);
    create(b);
    create(c, 3);
    create(d);
    const before = fs.statSync(path(d));
    startMaintenance();
    await execute({ op: "query", church: a, module: "membership", sql: "select id from people", args: [] });
    await assert.rejects(query(b, "select * from missingTable", []));
    await read(c);
    await delay(300);
    assert.equal(started, 0);
    assert.equal((await status()).remaining, 0);
    assert.equal((await status()).mode, "on-access");
    await Promise.all(Array.from({ length: 20 }, () => read(a)));
    assert.equal((await status()).remaining, 1);
    await waitFor(state => state.upgraded === 1);
    await read(a);
    await delay(150);
    assert.equal(started, 1);
    assert.equal((await status()).remaining, 0);
    assert.equal(inspect(a).version, 3);
    assert.equal(inspect(b).version, 2);
    assert.deepEqual(fs.statSync(path(d)), before);
    return;
  }
  if (scenario === "dedicated") {
    create(a);
    create(b);
    startMaintenance();
    await read(a);
    await waitFor(state => state.passes);
    assert.equal((await status()).enabled, true);
    assert.equal((await status()).checked, 1);
    assert.equal(inspect(a).version, 3);
    assert.equal(inspect(b).version, 2);
    return;
  }
  if (scenario === "requiredFailure") {
    create(a, 2, layout.slice(0, -1));
    const other = join(root, "unexpected-link");
    fs.linkSync(path(a), other);
    startMaintenance();
    for (let i = 0; i < 3; i++) await assert.rejects(read(a), /Required schema upgrade failed/);
    assert.equal((await status()).unresolved, 1);
    assert.equal((await status()).failed, 3);
    assert.equal((await status()).persistent, 1);
    fs.unlinkSync(other);
    assert.equal(await read(a), "山田");
    assert.equal((await status()).unresolved, 0);
    assert.equal((await status()).persistent, 0);
    return;
  }
  if (scenario === "required") {
    create(a, 2, layout.slice(0, -1));
    startMaintenance();
    assert.equal((await status()).enabled, false);
    await Promise.all([read(a), read(a)]);
    assert.equal(started, 1);
    assert.equal(inspect(a).layout.length, layout.length);
    assert.equal(inspect(a).version, 2);
    return;
  }

  create(a);
  create(b, scenario === "fault" ? 2 : 3);
  assert.equal(await read(b), "山田");
  const abandoned = join(root, ".upgrade-11111111-1234-1234-1234-111111111111");
  fs.writeFileSync(abandoned, "abandoned");
  fs.writeFileSync(abandoned + "-journal", "journal");
  const scratch = join(root, "backups", ".prepare-ab12cd", a);
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(join(scratch, ".20261201T123456.001Z-pre-upgrade-11111111-1234-1234-1234-111111111111.sqlite"), "copy");
  if (scenario === "reserved") {
    create(c);
    create(d);
    fs.writeFileSync(join(root, c + ".frozen"), "");
    const tx = await execute({ op: "begin", church: a });
    await write(a, "changed", tx.id);
    startMaintenance();
    backup.inProgress.add(d);
    await write(a, "changed", tx.id);
    await read(c);
    await read(d);
    await waitFor(state => state.deferred >= 3);
    assert.equal(started, 0);
    assert.equal((await status()).remaining, 3);
    await execute({ op: "commit", church: a, tx: tx.id });
    assert.equal(await read(a), "changed");
    for (const id of [a, c, d]) assert.equal(inspect(id).version, 2);
    return;
  }
  const inode = fs.statSync(path(a)).ino;
  if (scenario === "fault") fs.linkSync(path(a), join(root, "refuse-multiple-links"));
  else await write(a, "cached");
  startMaintenance();
  assert(!fs.existsSync(abandoned) && !fs.existsSync(abandoned + "-journal") && !fs.existsSync(scratch));
  assert.equal((await status()).enabled, true);
  await read(a);
  if (scenario === "fault") await read(b);
  await waitFor(state => state.active);
  // The owner can service other churches while the worker is busy.
  assert.equal(await read(b), "山田");
  await waitFor(state => scenario === "fault" ? state.upgraded : state.checked);
  if (waiting) await waiting;
  const state = await status();
  assert(!JSON.stringify(state).includes(a));
  if (scenario === "retry") {
    assert.equal(state.deferred, 1);
    await waitFor(state => state.upgraded);
    assert.equal(inspect(a).version, 3);
    assert.equal((await status()).retries, 1);
    assert.equal(await read(a), "changed");
    return;
  }
  if (scenario === "fault") {
    assert.equal(state.failed, 1);
    assert.equal(state.unresolved, 1);
    assert.equal(state.persistent, 0);
    assert.equal(state.upgraded, 1);
    assert.equal(await read(a), "山田");
    assert.equal(inspect(b).version, 3);
    return;
  }
  assert(checked);
  assert.equal(protocol, scenario === "busy" ? "discard" : "publish");
  assert.equal(state.failed, Number(scenario === "interruption"));
  assert.equal(state.upgraded, Number(scenario === "upgrade"));
  assert.equal(state.deferred, Number(["busy", "external"].includes(scenario)));
  assert.equal(inspect(a).version, scenario === "upgrade" ? 3 : 2);
  assert.equal(inode === fs.statSync(path(a)).ino, scenario !== "upgrade");
  assert.equal(await read(a), "changed");
  assert.equal(fs.statSync(path(a)).mode & 0o777, 0o600);
  assert(!fs.readdirSync(root).some(name => name.startsWith(".upgrade-")));
  const backups = join(root, "backups", a);
  const snapshot = join(backups, fs.readdirSync(backups).find(name => name.includes("pre-upgrade")));
  assert.equal(inspect(a, snapshot).version, 2);
  assert.equal(open(snapshot, db => db.prepare("SELECT lastName FROM membership_people").get().lastName), "cached");
}
