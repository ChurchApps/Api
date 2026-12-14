const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { spawn, spawnSync } = childProcess;
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");
const { DatabaseSync } = require("node:sqlite");
const { lockStore, migrate, readManifest, restore, scheduleBackups, snapshot } = require("./lifecycle.cjs");
const { upload, uploaded } = require("./s3-backup.cjs");
process.env.STORE_DIR = fs.mkdtempSync("/tmp/demo-church-store-");
delete process.env.STORE_LAYOUT;
const { createTables, execute } = require("./store.cjs");
const layout = ["membership", "attendance"].map((module) => ({
  module,
  name: "campuses",
  columns: [
    { name: "id", kind: "varchar", pk: true },
    { name: "churchId", kind: "varchar" },
    { name: "removed", kind: "bit", def: "b'0'" },
  ],
  indexes: [],
}));
const a = "LAB00000001",
  b = "LAB00000002";
test("one durable file per church, table collisions, no fallback or statement escape", async (t) => {
  t.after(() => fs.rmSync(process.env.STORE_DIR, { recursive: true, force: true }));
  const open = (church) => execute({ church, op: "create", layout });
  const run = (sql, args = [], church = a, module = "attendance") =>
    execute({ church, op: "query", module, sql, args });
  const read = "select * from `campuses` where removed=0";
  await assert.rejects(() => run(read));
  await assert.rejects(() => open("../bad/path"));
  await open(a);
  await open(b);
  const tags = await run("select has_tag(?, ?) as exact, has_tag(?, ?) as partial", [
    "music, Art ",
    "art",
    "heart, worship",
    "art",
  ]);
  assert.equal(tags.rows[0].exact, 1);
  assert.equal(tags.rows[0].partial, 0);
  await assert.rejects(() => open(a));
  const add = "insert into `campuses` (`id`,`churchId`) values (?,?)";
  assert.equal((await run(add, ["first", a])).changes, 1);
  await assert.rejects(() => run(add, ["second", b]));
  await assert.rejects(() => run("attach database ':memory:' as db"));
  await assert.rejects(() => run("drop table campuses"));
  await assert.rejects(() => run("select * from manifest"));
  await assert.rejects(() => run("select * from schema_migrations"));
  await assert.rejects(() => run("delete from schema_migrations"));
  await assert.rejects(() => run("select * from membership_campuses"));
  await assert.rejects(() => run("delete from attendance_campuses", [], a, "membership"));
  assert.equal((await run(read, [], b)).rows.length, 0);
  assert.equal((await run(read, [], a, "membership")).rows.length, 0);
  assert.equal((await run(read)).rows[0].id, "first");
  assert.equal((await run(read)).types.removed, "bit");
  for (const op of ["rollback", "commit"]) {
    const tx = (await execute({ op: "begin", church: a })).id;
    await execute({ church: a, op: "query", module: "attendance", sql: add, args: ["next", a], tx });
    assert.equal((await run(read)).rows.length, 1);
    await assert.rejects(() => execute({ church: b, op, tx }));
    await execute({ church: a, op, tx });
    await assert.rejects(() => execute({ church: a, op, tx }));
    assert.equal((await run(read)).rows.length, op === "commit" ? 2 : 1);
  }
});

test("offline customization upgrade is additive, scoped and idempotent", (t) => {
  const { upgrade } = require("./upgrade.cjs");
  const dir = fs.mkdtempSync("/tmp/demo-additive-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = dir + "/" + a + ".sqlite";
  const db = new DatabaseSync(file);
  db.exec("create table manifest(church text,layout text)");
  const before = [...layout, ...["people", "questions"].map((name) => ({ ...layout[0], name }))];
  db.prepare("insert into manifest values (?,?)").run(a, JSON.stringify(before));
  createTables(db, a, before);
  db.prepare("insert into attendance_campuses(id,churchId) values(?,?)").run("original", a);
  db.close();
  const additions = ["churchCustomizations", "customFieldValues", "customFields"].map((name) => ({
    ...layout[0],
    name,
  }));
  assert.throws(() =>
    upgrade(file, [...additions.slice(0, 2), { ...additions[2], indexes: [{ columns: ["bad column"] }] }]),
  );
  assert.equal(upgrade(file, additions), 5);
  assert.equal(upgrade(file, additions), 0);
  const check = new DatabaseSync(file);
  try {
    assert.equal(check.prepare("select id from attendance_campuses").get().id, "original");
    assert.equal(JSON.parse(check.prepare("select layout from manifest").get().layout).length, 7);
    check.prepare("select disablePrivateMessages,showIf from membership_people,membership_questions").all();
    assert.throws(() => check.prepare("insert into membership_customFields(id,churchId) values(?,?)").run("wrong", b));
  } finally {
    check.close();
  }
});

function lifecycleFixture(t) {
  const root = fs.mkdtempSync("/tmp/church-lifecycle-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backups = path.join(root, "backups");
  const file = (church = a) => path.join(root, church + ".sqlite");
  const make = (church) => {
    const db = new DatabaseSync(file(church));
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?, ?)").run(church, JSON.stringify(layout));
    createTables(db, church, layout);
    db.exec("PRAGMA journal_mode=WAL");
    db.prepare("INSERT INTO attendance_campuses (id, churchId) VALUES (?, ?)").run("first", church);
    db.close();
  };
  const list = (reason, church = a) => {
    const dir = path.join(backups, church);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => !name.startsWith(".") && name.includes("-" + reason + "-"))
      .map((name) => path.join(dir, name));
  };
  const read = (fn, target = file()) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  make(a);
  make(b);
  return { root, backups, file, list, read };
}

const upgraded = [
  {
    ...layout[1],
    columns: [...layout[1].columns, { name: "visible", kind: "bit", def: "b'1'", required: true }],
    indexes: [{ columns: ["removed"] }],
  },
  { ...layout[0], name: "newTable" },
  layout[0],
];

test("the worker upgrades a legacy file on first use and keeps the prior snapshot", (t) => {
  const { root, backups, file, list, read } = lifecycleFixture(t);
  const canonical = path.join(root, "layout.json");
  fs.writeFileSync(canonical, JSON.stringify(upgraded));
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const assert = require('node:assert/strict');
    const { execute } = require('./store.cjs');
    const church = '${a}';
    const query = (sql, args = [], tx) => execute({ op: 'query', church, module: 'attendance', sql, args, tx });
    (async () => {
      const replies = await Promise.all([query('SELECT visible FROM campuses'), query('SELECT visible FROM campuses')]);
      for (const { rows, types } of replies) {
        assert.equal(rows[0].visible, 1);
        assert.equal(types.visible, 'bit');
      }
      await assert.rejects(query('SELECT * FROM manifest'));
      await assert.rejects(query('PRAGMA user_version'));
      await assert.rejects(query('DROP TABLE newTable'));
      await assert.rejects(query('INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['wrong', '${b}']));
      const { id } = await execute({ op: 'begin', church });
      await query('UPDATE campuses SET visible=0', [], id);
      assert.equal((await query('SELECT visible FROM campuses')).rows[0].visible, 1);
      await execute({ op: 'commit', church, tx: id });
      assert.equal((await query('SELECT visible FROM campuses')).rows[0].visible, 0);
    })().catch((err) => { console.error(err); process.exitCode = 1; });
  `,
    ],
    {
      cwd: __dirname,
      encoding: "utf8",
      env: { ...process.env, STORE_DIR: root, STORE_LAYOUT: canonical, STORE_BACKUPS: backups },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const prior = list("pre-upgrade");
  assert.equal(prior.length, 1);
  assert.equal(
    read((db) => readManifest(db, a).version, prior[0]),
    0,
  );
  assert.equal(
    read((db) => readManifest(db, a).version),
    2,
  );
  assert.equal(
    read((db) => readManifest(db, b).version, file(b)),
    0,
  );
  assert.equal(
    read((db) => db.prepare("SELECT id FROM attendance_campuses").get().id, prior[0]),
    "first",
  );
  assert.throws(() => read((db) => db.prepare("SELECT visible FROM attendance_campuses"), prior[0]));
});

test("refused migrations preserve data, schema and version on disk", async (t) => {
  const { backups, file, list, read } = lifecycleFixture(t);
  const dropped = [layout[1]];
  await assert.rejects(migrate(file(), a, dropped, backups), /Table removed/);
  assert.equal(list("pre-upgrade").length, 0);
  const duplicate = new DatabaseSync(file());
  duplicate.prepare("INSERT INTO attendance_campuses (id, churchId) VALUES (?, ?)").run("second", a);
  duplicate.close();
  const conflicting = upgraded.map((table) =>
    table.module === "attendance" ? { ...table, indexes: [{ unique: true, columns: ["removed"] }] } : table,
  );
  await assert.rejects(migrate(file(), a, conflicting, backups), /UNIQUE constraint failed/);
  assert.equal(
    read((db) => readManifest(db, a).version),
    0,
  );
  assert.equal(
    read((db) => db.prepare("SELECT COUNT(*) AS count FROM attendance_campuses").get().count),
    2,
  );
  assert.throws(() => read((db) => db.prepare("SELECT * FROM attendance_newTable")));
  assert.equal(list("pre-upgrade").length, 1);
  assert.equal(await migrate(file(), a, upgraded, backups), true);
  assert.equal(await migrate(file(), a, upgraded, backups), false);
  assert.equal(list("pre-upgrade").length, 2);
});

test("a live WAL backup excludes uncommitted writes and restores exactly one church", async (t) => {
  const { root, backups, file, list, read } = lifecycleFixture(t);
  const write = new DatabaseSync(file());
  let writeOpen = true;
  t.after(() => {
    if (writeOpen) write.close();
  });
  write.exec("PRAGMA journal_mode=WAL");
  const insert = write.prepare("INSERT INTO attendance_campuses (id, churchId) VALUES (?, ?)");
  insert.run("committed", a);
  write.exec("BEGIN IMMEDIATE");
  insert.run("pending", a);
  const copying = snapshot(file(), a, backups, "periodic");
  write.exec("COMMIT");
  const source = await copying;
  write.close();
  writeOpen = false;
  const rows = (db) =>
    db
      .prepare("SELECT id FROM attendance_campuses ORDER BY id")
      .all()
      .map((row) => row.id);
  assert.deepEqual(read(rows, source), ["committed", "first"]);

  const cli = path.join(__dirname, "lifecycle.cjs");
  const runRestore = (church) =>
    spawnSync(process.execPath, [cli, "restore", church, source], {
      encoding: "utf8",
      env: { ...process.env, STORE_DIR: root, STORE_BACKUPS: backups, STORE_LAYOUT: "" },
    });
  const lock = lockStore(root);
  try {
    assert.match(runRestore(a).stderr, /Another church store worker or restore/);
  } finally {
    lock.close();
  }
  assert.match(runRestore(b).stderr, /Church mismatch/);
  assert.deepEqual(read(rows), ["committed", "first", "pending"]);
  assert.deepEqual(read(rows, file(b)), ["first"]);
  assert.equal(list("pre-restore").length, 0);

  const rollback = await restore(root, backups, upgraded, a, source);
  assert.deepEqual(read(rows), ["committed", "first"]);
  assert.deepEqual(read(rows, rollback), ["committed", "first", "pending"]);
  assert.deepEqual(read(rows, file(b)), ["first"]);
  assert.equal(
    read((db) => db.prepare("PRAGMA user_version").get().user_version),
    2,
  );
  assert.equal(
    read((db) => db.prepare("SELECT visible FROM attendance_campuses").get().visible),
    1,
  );
});

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("Timed out waiting for periodic backup");
}

test("periodic backups skip unchanged files and detect WAL-only writes", async (t) => {
  const { root, backups, file, list, read } = lifecycleFixture(t);
  const db = new DatabaseSync(file());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  t.after(() => db.close());
  const inProgress = new Set();
  const timer = scheduleBackups(root, backups, 30, 2, { inProgress });
  t.after(() => clearInterval(timer));
  await until(() => list("periodic").length === 1 && list("periodic", b).length === 1);
  await wait(100);
  assert.equal(list("periodic").length, 1);
  assert.equal(list("periodic", b).length, 1);
  const original = fs.statSync(file(), { bigint: true }).mtimeNs;
  for (const id of ["next", "latest"]) {
    db.prepare("INSERT INTO attendance_campuses (id, churchId) VALUES (?, ?)").run(id, a);
    await until(() => {
      // The snapshot becomes visible just before the sweep prunes expired copies.
      if (inProgress.has(a)) return false;
      const last = list("periodic").at(-1);
      return last && read((backup) => backup.prepare("SELECT id FROM attendance_campuses WHERE id=?").get(id), last);
    });
  }
  assert.equal(fs.statSync(file(), { bigint: true }).mtimeNs, original);
  assert.equal(list("periodic").length, 2);
  assert.equal(list("periodic", b).length, 1);
});

test("S3 startup backups retry an unchanged snapshot and persist successful upload receipts", async (t) => {
  const { root, backups, file, list } = lifecycleFixture(t);
  t.mock.method(console, "error", () => {});
  const bucket = "church-store-backup-test";
  const previousBucket = process.env.STORE_S3_BUCKET;
  process.env.STORE_S3_BUCKET = bucket;
  t.after(() => {
    if (previousBucket === undefined) delete process.env.STORE_S3_BUCKET;
    else process.env.STORE_S3_BUCKET = previousBucket;
  });

  const historical = await snapshot(file(), a, backups, "pre-upgrade");
  const calls = new Map();
  let recoveredKey;
  t.mock.method(childProcess, "execFile", (command, args, _options, done) => {
    try {
      assert.equal(command, "/usr/bin/aws");
      assert.deepEqual(args.slice(0, 2), ["s3api", "put-object"]);
      const option = (name) => {
        const inline = args.find((arg) => arg.startsWith(name + "="));
        return inline ? inline.slice(name.length + 1) : args[args.indexOf(name) + 1];
      };
      const body = option("--body");
      const key = option("--key");
      const checksum = createHash("sha256").update(fs.readFileSync(body)).digest("base64");
      assert.equal(option("--region"), "us-east-2");
      assert.equal(option("--bucket"), bucket);
      const expected = "churches/" + path.basename(path.dirname(body)) + "/" + path.basename(body);
      if (key === expected && body === historical) throw Error("An error occurred (PreconditionFailed)");
      if (body === historical) {
        assert.ok(key.startsWith(expected.slice(0, -".sqlite".length) + "-retry-"));
        assert.match(key, /-retry-[a-f0-9-]+\.sqlite$/);
        recoveredKey = key;
      } else {
        assert.equal(key, expected);
      }
      assert.equal(option("--if-none-match"), "*");
      assert.equal(option("--checksum-algorithm"), "SHA256");
      assert.equal(option("--checksum-sha256"), checksum);
      assert.equal(option("--server-side-encryption"), "AES256");
      calls.set(body, (calls.get(body) || 0) + 1);
      if (body.includes("-periodic-") && calls.get(body) === 1) throw Error("temporary S3 failure");
      done(null, JSON.stringify({ ChecksumSHA256: checksum }));
    } catch (err) {
      done(err);
    }
  });

  const timer = scheduleBackups(root, backups, 30, 3);
  t.after(() => clearInterval(timer));
  const verified = (church) => list("periodic", church).filter(uploaded);
  await until(() => verified(a).length === 1 && verified(b).length === 1 && uploaded(historical));
  await wait(100);
  for (const church of [a, b]) {
    const [copy] = verified(church);
    assert.equal(list("periodic", church).length, 1);
    assert.equal(calls.get(copy), 2);
  }
  assert.equal(calls.get(historical), 1);
  assert.deepEqual(await upload(historical, a), {
    key: recoveredKey,
    sha256: createHash("sha256").update(fs.readFileSync(historical)).digest("hex"),
  });
  assert.equal(calls.get(historical), 1);
});

function workerScript(root, backups, script, env = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const assert = require('node:assert/strict');
    const { DatabaseSync } = require('node:sqlite');
    const { setTimeout: wait } = require('node:timers/promises');
    const { execute, restoreChurch, startMaintenance } = require('./store.cjs');
    const a = '${a}', b = '${b}';
    const query = (church, sql, args = [], tx) => execute({ op: 'query', module: 'attendance', church, sql, args, tx });
    const begin = async () => (await execute({ op: 'begin', church: a })).id;
    const rows = async (church = a) => (await query(church, 'SELECT id FROM campuses ORDER BY id')).rows.map((row) => row.id);
    (async () => { ${script} })().catch((err) => { console.error(err); process.exitCode = 1; });
  `,
    ],
    {
      cwd: __dirname,
      encoding: "utf8",
      timeout: 7000,
      env: { ...process.env, STORE_DIR: root, STORE_BACKUPS: backups, STORE_LAYOUT: "", STORE_CONTROL: "", ...env },
    },
  );
  assert.equal(result.status, 0, result.error || result.stderr);
}

test("same-church writers queue while reads and other churches remain available", (t) => {
  const { root, backups, file } = lifecycleFixture(t);
  workerScript(
    root,
    backups,
    `
    const external = new DatabaseSync(${JSON.stringify(file())});
    external.exec('BEGIN IMMEDIATE');
    await assert.rejects(begin, /locked/);
    external.close();
    const tx = await begin();
    await query(a, 'INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['rolled-back', a], tx);
    const writes = [];
    const pending = Array.from({ length: 8 }, (_, i) => (async () => {
      const id = await begin();
      writes.push(i);
      await query(a, 'INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['next-' + i, a], id);
      await execute({ op: 'commit', church: a, tx: id });
    })());
    const returning = query(a, 'WITH added(id) AS (VALUES (?)) INSERT INTO campuses (id, churchId) SELECT id, ? FROM added RETURNING id', ['queued', a]);
    await query(b, 'INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['other', b]);
    assert.deepEqual(await rows(), ['first']);
    assert.deepEqual(await rows(b), ['first', 'other']);
    assert.deepEqual(writes, []);
    await execute({ op: 'rollback', church: a, tx });
    await Promise.all(pending);
    assert.deepEqual(writes, Array.from({ length: 8 }, (_, i) => i));
    assert.equal((await returning).rows[0].id, 'queued');
    assert.deepEqual(await rows(), ['first', ...writes.map((i) => 'next-' + i), 'queued']);
  `,
  );
});

test("church write queue times out and releases expired transactions", (t) => {
  const { root, backups } = lifecycleFixture(t);
  workerScript(
    root,
    backups,
    `
    const watchdog = setTimeout(() => { throw Error('Write queue test did not finish'); }, 3000);
    try {
      const tx = await begin();
      await query(a, 'INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['expired', a], tx);
      await assert.rejects(begin, /write queue timed out/);
      await wait(70);
      const next = await begin();
      await assert.rejects(execute({ op: 'commit', church: a, tx }), /Invalid transaction/);
      await execute({ op: 'commit', church: a, tx: next });
      assert.deepEqual(await rows(), ['first']);
    } finally {
      clearTimeout(watchdog);
    }
  `,
    { STORE_WRITE_WAIT_MS: "60", STORE_TRANSACTION_MS: "160" },
  );
});

test("the running worker pauses just the restored church and reopens its file", async (t) => {
  const { root, backups, file } = lifecycleFixture(t);
  const source = await snapshot(file(), a, backups, "pre-upgrade");
  const other = await snapshot(file(b), b, backups, "pre-upgrade");
  workerScript(
    root,
    backups,
    `
    const fs = require('node:fs');
    const source = ${JSON.stringify(source)};
    startMaintenance();
    for (let i = 0; i < 100; i++) {
      const done = [a, b].every((church) => fs.readdirSync(${JSON.stringify(backups)} + '/' + church).some((name) => name.includes('-periodic-') && !name.startsWith('.')));
      if (done) break;
      await wait(20);
    }
    await wait(50);
    await query(a, 'INSERT INTO campuses (id, churchId) VALUES (?, ?)', ['current', a]);
    const tx = await begin();
    await assert.rejects(restoreChurch(a, source), /Church storage is busy/);
    await execute({ op: 'rollback', church: a, tx });
    await assert.rejects(restoreChurch(a, ${JSON.stringify(other)}), /Church mismatch/);
    assert.deepEqual(await rows(), ['current', 'first']);
    const restoring = restoreChurch(a, source);
    await assert.rejects(rows(), /paused for restore/);
    await assert.rejects(restoreChurch(a, source), /Church storage is busy/);
    assert.deepEqual(await rows(b), ['first']);
    assert.match(await restoring, /pre-restore/);
    assert.deepEqual(await rows(), ['first']);
    assert.deepEqual(await rows(b), ['first']);
  `,
  );
});

test("the worker only accepts named church backups over its host-local socket", async (t) => {
  const { root, backups, file, list, read } = lifecycleFixture(t);
  const source = await snapshot(file(), a, backups, "pre-upgrade");
  const db = new DatabaseSync(file());
  db.prepare("INSERT INTO attendance_campuses (id, churchId) VALUES (?, ?)").run("changed", a);
  db.close();

  const socket = path.join(root, "control.sock");
  const server = spawn(process.execPath, [path.join(__dirname, "store.cjs")], {
    env: {
      ...process.env,
      STORE_DIR: root,
      STORE_BACKUPS: backups,
      STORE_CONTROL: socket,
      STORE_LAYOUT: "",
      STORE_BACKUP_INTERVAL_MS: "3600000",
      HOST: "127.0.0.1",
      PORT: "0",
    },
    stdio: "ignore",
  });
  const exited = once(server, "exit");
  try {
    await until(() => fs.existsSync(socket) && list("periodic", b).length === 1);
    assert.equal(fs.lstatSync(socket).mode & 0o777, 0o600);
    const { request } = require("./control.cjs");
    await assert.rejects(request(socket, a, "../" + path.basename(source)), /backup filename/);
    await assert.rejects(request(socket, b, path.basename(source)), /Restore refused/);
    const result = await request(socket, a, path.basename(source));
    assert.match(result.previous, /pre-restore/);
    assert.deepEqual(
      read((live) =>
        live
          .prepare("SELECT id FROM attendance_campuses")
          .all()
          .map((r) => r.id),
      ),
      ["first"],
    );
    assert.equal(
      read((live) => live.prepare("SELECT COUNT(*) AS n FROM attendance_campuses").get().n, file(b)),
      1,
    );
  } finally {
    server.kill();
    await exited;
  }
});

test("only an explicitly provisioned synthetic drill can be frozen, after successful upload", async (t) => {
  const fsRoot = fs.mkdtempSync("/tmp/drill-test-");
  // Re-import with the test directory. No live storage or AWS calls.
  delete require.cache[require.resolve("./store.cjs")];
  t.after(() => {
    delete process.env.STORE_S3_BUCKET;
    fs.rmSync(fsRoot, { recursive: true, force: true });
  });
  process.env.STORE_DIR = fsRoot;
  process.env.STORE_S3_BUCKET = "unit-test";
  const { execute: call } = require("./store.cjs");
  const church = "DRL00000001";
  const peer = "DRL00000002";
  await call({ church: peer, op: "create", layout });
  await assert.rejects(call({ church: peer, op: "drillFreeze" }));
  await assert.rejects(call({ church: a, op: "drillCreate", layout }));
  await call({ church, op: "drillCreate", layout });
  const request = { church, module: "membership", op: "query", sql: "select * from campuses", args: [] };
  const tx = (await call({ church, op: "begin" })).id;
  await assert.rejects(call({ church, op: "drillFreeze" }));
  await call({ church, op: "rollback", tx });
  const upload = t.mock.method(require("./s3-backup.cjs"), "upload", async () => {
    throw Error("offline");
  });
  await assert.rejects(call({ church, op: "drillFreeze" }), /offline/);
  assert((await call(request)).ok);
  upload.mock.mockImplementation(async () => ({ key: "ok" }));
  assert.equal((await call({ church, op: "drillBackup" })).key, "ok");
  assert((await call(request)).ok);
  assert.equal((await call({ church, op: "drillFreeze" })).key, "ok");
  await assert.rejects(call(request), /paused/);
  const restarted = spawnSync(process.execPath, ["-e", `
    const { execute } = require("./store.cjs");
    const request = ${JSON.stringify(request)};
    (async () => {
      await require("node:assert/strict").rejects(execute(request), {code:"STORE_PAUSED"});
      await require("node:assert/strict").rejects(execute({...request,op:"begin"}), {code:"STORE_PAUSED"});
      await execute({...request,church:${JSON.stringify(peer)}});
    })().catch(() => {process.exitCode=1});
  `], { cwd: __dirname });
  assert.equal(restarted.status, 0, restarted.stderr.toString());
  assert((await call({ ...request, church: peer })).ok);
});

test("registration accepts both pilot layouts and rejects partial ownership upgrades", (t) => {
  const root = fs.mkdtempSync("/tmp/ownership-versions-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const canonical = path.join(root, "layout.json");
  const additions =
    "roles roleMembers rolePermissions memberPermissions apiKeys domains sites webhookDeliveries webhooks"
      .split(" ")
      .map((name) => ({ ...layout[0], name }));
  fs.writeFileSync(canonical, JSON.stringify([...layout, ...additions]));
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const assert = require("node:assert/strict");
    const { execute } = require("./store.cjs");
    const full = require(process.env.STORE_LAYOUT);
    (async () => {
      for (const [church,layout] of [["LAB00000001",full.slice(0,2)],["LAB00000002",full]]) {
        await execute({op:"create",church,layout});
        const rows = (await execute({op:"query",church,module:"membership",sql:"SELECT id FROM roles",args:[]})).rows;
        assert.equal(rows.length,0);
      }
      await assert.rejects(execute({op:"create",church:"LAB00000003",layout:full.slice(0,-1)}),/differs/);
    })().catch(err => { console.error(err); process.exitCode=1; });
  `,
    ],
    { cwd: __dirname, encoding: "utf8", env: { ...process.env, STORE_DIR: root, STORE_LAYOUT: canonical } },
  );
  assert.equal(result.status, 0, result.stderr);
});
