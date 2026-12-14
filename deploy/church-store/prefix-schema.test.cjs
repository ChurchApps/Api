const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
  createTables,
  initializeSchema,
  key,
  migrate,
  physical,
  physicalVersion,
  quote,
  readManifest,
  restore,
  schemaMigrations,
  verify,
} = require("./lifecycle.cjs");

const church = "TST00000001";
const columns = [
  { name: "id", kind: "char", pk: true },
  { name: "churchId", kind: "char" },
  { name: "label", kind: "varchar" },
];
const layout = [
  { module: "membership", name: "people", columns, indexes: [] },
  {
    module: "attendance",
    name: "groupMembers",
    columns,
    indexes: [{ columns: ["label"], unique: true }],
  },
  {
    module: "attendance",
    name: "campuses",
    columns,
    indexes: [{ columns: ["label"] }],
  },
  { module: "membership", name: "campuses", columns, indexes: [] },
  { module: "content", name: "playlists", columns, indexes: [] },
  { module: "giving", name: "settings", columns, indexes: [] },
  { module: "doing", name: "plans", columns, indexes: [] },
  { module: "messaging", name: "deliveryReceipts", columns, indexes: [] },
  {
    module: "content",
    name: "membership_people",
    columns,
    indexes: [{ columns: ["label"] }],
  },
  { module: "membership", name: "people_idx0", columns, indexes: [] },
];

function withDatabase(file, action) {
  const db = new DatabaseSync(file);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function fixture(t, version) {
  const root = fs.mkdtempSync(join(tmpdir(), "prefix-schema-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = join(root, church + ".sqlite");
  const backups = join(root, "backups");
  withDatabase(file, (db) => {
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
    createTables(db, church, layout, version);
    if (version) initializeSchema(db, schemaMigrations.slice(0, version));
    else db.exec("PRAGMA user_version=82");
    for (const table of layout) {
      const name = quote(physical(table.module, table.name, version));
      db.prepare(`INSERT INTO ${name} VALUES ('one', ?, ?), ('two', ?, ?)`).run(
        church,
        `${table.module}.${table.name}`,
        church,
        "other",
      );
    }
  });
  return { root, file, backups };
}

function checkRows(db, version) {
  for (const table of layout) {
    const name = quote(physical(table.module, table.name, version));
    const rows = db.prepare(`SELECT id, churchId, label FROM ${name} ORDER BY id`).all();
    assert.deepEqual(rows.map(Object.values), [
      ["one", church, `${table.module}.${table.name}`],
      ["two", church, "other"],
    ]);
  }
}

test("v2 provisioning and a v1 upgrade produce the same table and index names", async (t) => {
  assert.equal(physical("membership", "people"), "membership_people");
  assert.equal(physical("attendance", "groupMembers", 2), "attendance_groupMembers");
  assert.equal(physical("attendance", "groupMembers", 0), "groupMembers");
  assert.equal(physical("attendance", "campuses", 1), "attendance_campuses");
  assert.equal(key("attendance", "groupMembers"), "attendance_groupmembers");

  const current = fixture(t, 2);
  const old = fixture(t, 1);
  const rootPages = (db) =>
    db
      .prepare("SELECT name,rootpage FROM sqlite_schema WHERE type='table'")
      .all()
      .map((row) => [row.name, row.rootpage]);
  const oldRoots = new Map(withDatabase(old.file, rootPages));
  assert.equal(
    withDatabase(old.file, (db) => verify(db, church).physicalVersion),
    1,
  );
  assert.equal(await migrate(old.file, church, null, old.backups), true);
  assert.equal(await migrate(old.file, church, null, old.backups), false);
  const schema = (db) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name").all();
  assert.deepEqual(withDatabase(old.file, schema), withDatabase(current.file, schema));

  withDatabase(old.file, (db) => {
    const expected = { layout, version: 2, legacy: false, physicalVersion: 2 };
    assert.deepEqual(verify(db, church), expected);
    assert.deepEqual(readManifest(db, church), expected);
    assert.equal(physicalVersion(db), 2);
    checkRows(db, 2);
    const roots = new Map(rootPages(db));
    for (const table of layout) {
      assert.equal(roots.get(physical(table.module, table.name)), oldRoots.get(physical(table.module, table.name, 1)));
    }
    const indexes = db.prepare("PRAGMA index_list('attendance_groupMembers')").all();
    assert(indexes.some((index) => index.name === "attendance_groupMembers_idx0" && index.unique === 1));
    assert.throws(
      () => db.prepare("INSERT INTO attendance_groupMembers VALUES ('three',?,'OTHER')").run(church),
      /UNIQUE constraint failed/,
    );
    assert.throws(
      () => db.prepare("INSERT INTO membership_people VALUES ('three','BAD00000001','other')").run(),
      /CHECK constraint failed/,
    );
  });
  const snapshots = fs.readdirSync(join(old.backups, church));
  assert.equal(snapshots.length, 1);
  assert.match(snapshots[0], /-pre-upgrade-/);
  withDatabase(join(old.backups, church, snapshots[0]), (db) => {
    assert.equal(physicalVersion(db), 1);
    assert.equal(verify(db, church).version, 1);
    checkRows(db, 1);
  });
});

test("a later migration failure rolls back renames, unique indexes and history on an unmarked tenant", async (t) => {
  const { root, file, backups } = fixture(t, 0);
  const failing = [
    ...schemaMigrations,
    {
      version: 3,
      name: "test_interrupt_after_prefix",
      up({ db }) {
        assert.equal(physicalVersion(db), 2);
        checkRows(db, 2);
        throw Error("interrupt after the prefix migration");
      },
    },
  ];
  await assert.rejects(migrate(file, church, layout, backups, failing), /interrupt after the prefix migration/);
  withDatabase(file, (db) => {
    assert.deepEqual(verify(db, church), {
      layout,
      version: 82,
      legacy: true,
      physicalVersion: 1,
    });
    assert.equal(physicalVersion(db), 1);
    checkRows(db, 1);
    assert.throws(
      () => db.prepare("INSERT INTO groupMembers VALUES ('three',?,'OTHER')").run(church),
      /UNIQUE constraint failed/,
    );
  });

  const [snapshot] = fs.readdirSync(join(backups, church));
  const source = join(backups, church, snapshot);
  const replacement = join(root, "restore");
  fs.mkdirSync(replacement);
  await restore(replacement, backups, null, church, source);
  withDatabase(join(replacement, church + ".sqlite"), (db) => {
    assert.equal(verify(db, church).version, 2);
    assert.deepEqual(
      db
        .prepare("SELECT name FROM schema_migrations ORDER BY version")
        .all()
        .map((row) => row.name),
      schemaMigrations.map((step) => step.name),
    );
    checkRows(db, 2);
  });
  withDatabase(source, (db) => {
    assert.equal(verify(db, church).version, 82);
    checkRows(db, 1);
  });
});

test("verification checks physical objects against the migration history", async (t) => {
  const { file } = fixture(t, 2);
  withDatabase(file, (db) => {
    db.exec("ALTER TABLE attendance_groupMembers RENAME TO groupMembers");
    assert.throws(() => verify(db, church), /Unexpected database schema: attendance_groupMembers/);
    db.exec("ALTER TABLE groupMembers RENAME TO attendance_groupMembers");
    db.exec(
      "DROP INDEX attendance_groupMembers_idx0; CREATE INDEX attendance_groupMembers_idx0 ON attendance_groupMembers (label)",
    );
    assert.throws(() => verify(db, church), /Unexpected database schema: attendance_groupMembers_idx0/);
  });

  const old = fixture(t, 1);
  withDatabase(old.file, (db) => {
    db.prepare("INSERT INTO schema_migrations (version,name) VALUES (?,?)").run(2, schemaMigrations[1].name);
    db.exec("PRAGMA user_version=2");
    assert.equal(physicalVersion(db), 2);
    assert.throws(() => verify(db, church), /Unexpected database schema/);
  });
  await assert.rejects(migrate(old.file, church, null, old.backups), /Unexpected database schema/);
});
