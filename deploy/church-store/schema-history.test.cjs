const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { migrate, restore, verify, createTables, initializeSchema, schemaMigrations } = require("./lifecycle.cjs");
const church = "TST00000001";
const layout = [
  {
    module: "membership",
    name: "people",
    indexes: [],
    columns: [
      { name: "id", kind: "char", pk: 1 },
      { name: "churchId", kind: "char" },
      { name: "name", kind: "varchar" },
    ],
  },
];
const desired = structuredClone(layout);
desired[0].columns.push({ name: "visible", kind: "bit", required: 1, def: "b'1'" });
desired[0].indexes.push({ unique: false, columns: ["name"] });
function fixture(t, legacy = false) {
  const root = fs.mkdtempSync(join(tmpdir(), "schema-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = join(root, church + ".sqlite");
  const backups = join(root, "backups");
  function open(action, path = file) {
    const db = new DatabaseSync(path);
    try {
      return action(db);
    } finally {
      db.close();
    }
  }
  open((db) => {
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES(?,?)").run(church, JSON.stringify(layout));
    createTables(db, church, layout);
    if (legacy) db.exec("PRAGMA user_version=17");
    else initializeSchema(db);
    db.prepare("INSERT INTO membership_people VALUES('one',?,'test')").run(church);
  });
  const old = new Date("2021-01-01T00:00:00Z");
  fs.utimesSync(file, old, old);
  return { file, root, open, backups };
}

const releases = [
  ...schemaMigrations,
  {
    version: 4,
    name: "test_backfill",
    up({ db, church }) {
      db.prepare("UPDATE membership_people SET name=name||'2' WHERE churchId=?").run(church);
    },
  },
  {
    version: 5,
    name: "test_rename",
    up({ db, layout }) {
      db.exec('ALTER TABLE "membership_people" RENAME COLUMN "name" TO "displayName"');
      layout[0].columns[2].name = "displayName";
      for (const idx of layout[0].indexes) idx.columns = idx.columns.map((c) => (c === "name" ? "displayName" : c));
      return layout;
    },
  },
  {
    version: 6,
    name: "test_after_rename",
    up({ db }) {
      db.exec("UPDATE membership_people SET displayName=displayName||'4'");
    },
  },
];
const final = structuredClone(desired);
final[0].columns[2].name = "displayName";
final[0].indexes[0].columns = ["displayName"];

test("a dormant church catches up in order once, including data, rename, column, index and old backup recovery", async (t) => {
  const { file, root, open, backups } = fixture(t);
  const old = join(root, "old.sqlite");
  fs.copyFileSync(file, old);
  const check = () =>
    open((db) => {
      const meta = verify(db, church, releases);
      assert.equal(meta.version, 6);
      assert.equal(meta.legacy, false);
      assert.deepEqual(
        db
          .prepare("select displayName,visible from membership_people")
          .all()
          .map((x) => [x.displayName, x.visible]),
        [["test24", 1]],
      );
      const rows = db.prepare("SELECT version,name,appliedAt FROM schema_migrations ORDER BY version").all();
      assert.deepEqual(
        rows.map((x) => x.name),
        releases.map((s) => s.name),
      );
      for (const row of rows) assert.match(row.appliedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    });
  assert(await migrate(file, church, final, backups, releases));
  check();
  assert.equal(await migrate(file, church, final, backups, releases), false);
  assert.equal(fs.readdirSync(join(backups, church)).length, 1);
  await assert.rejects(() => migrate(file, church, desired, backups), /newer/);
  const restored = join(root, "replacement");
  fs.mkdirSync(restored);
  await restore(restored, backups, final, church, old, releases);
  open(
    (db) => {
      assert.equal(verify(db, church, releases).version, 6);
      assert.equal(db.prepare("select displayName from membership_people").get().displayName, "test24");
    },
    join(restored, church + ".sqlite"),
  );
  open((db) => assert.equal(verify(db, church).version, 3), old);
});

test("legacy counters are never release IDs and a mid-upgrade failure preserves the old file and restore target", async (t) => {
  const { file, root, open, backups } = fixture(t, true);
  const old = join(root, "legacy.sqlite");
  fs.copyFileSync(file, old);
  const failed = [
    ...releases.slice(0, 5),
    {
      version: 6,
      name: "fail",
      up() {
        throw Error("simulated interruption");
      },
    },
  ];
  await assert.rejects(migrate(file, church, final, backups, failed), /simulated interruption/);
  open((db) => {
    assert.equal(verify(db, church).version, 17);
    assert.equal(db.prepare("select name from membership_people").get().name, "test");
    assert.equal(db.prepare("pragma application_id").get().application_id, 0);
    assert.throws(() => db.prepare("select * from schema_migrations"));
  });
  assert(await migrate(file, church, desired, backups));
  open((db) => assert.equal(verify(db, church).version, 3));
  await assert.rejects(restore(root, backups, final, church, old, failed), /simulated interruption/);
  open((db) => assert.equal(db.prepare("select visible from membership_people").get().visible, 1));
  assert(await migrate(file, church, final, backups, releases));
  open((db) => assert.equal(db.prepare("select displayName from membership_people").get().displayName, "test24"));
});

test("schema markers fail closed for gaps, edits, future versions and reserved application tables", async (t) => {
  for (const stmt of [
    "DROP TABLE schema_migrations",
    "DELETE FROM schema_migrations",
    "UPDATE schema_migrations SET name='wrong'",
    "PRAGMA application_id=0",
    "PRAGMA user_version=500",
  ]) {
    const { file, open, backups } = fixture(t);
    open((db) => db.exec(stmt));
    await assert.rejects(migrate(file, church, layout, backups), /migration history|newer/);
    assert(!fs.existsSync(backups));
  }
  const { file, backups } = fixture(t);
  await assert.rejects(migrate(file, church, layout, backups, [...schemaMigrations, releases[4]]), /sequence/);
  assert.throws(() => require("./lifecycle.cjs").validateLayout([{ ...layout[0], name: "schema_migrations" }]));
});

test("a startup reader delays WAL activation without losing or replaying the first write", async (t) => {
  const { root, file, open } = fixture(t);
  const previous = { ...process.env };
  process.env.STORE_DIR = root;
  process.env.STORE_LAYOUT = join(root, "layout.json");
  fs.writeFileSync(process.env.STORE_LAYOUT, JSON.stringify(desired));
  delete process.env.STORE_S3_BUCKET;
  t.after(() => {
    for (const key of ["STORE_DIR", "STORE_LAYOUT", "STORE_S3_BUCKET"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const { execute } = require("./store.cjs");
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM membership_people").all();
  const release = setTimeout(() => reader.close(), 125);
  t.after(() => {
    clearTimeout(release);
    if (reader.isOpen) reader.close();
  });
  const write = () =>
    execute({
      op: "query",
      church,
      module: "membership",
      sql: "UPDATE people SET name=name||'!' WHERE id=?",
      args: ["one"],
    });
  await Promise.all([write(), write()]);
  open((db) => {
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("SELECT name FROM membership_people").get().name, "test!!");
    assert.equal(verify(db, church).layout[0].columns.at(-1).name, "visible");
  });
});
