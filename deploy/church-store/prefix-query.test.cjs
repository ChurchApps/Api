const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { after, test } = require("node:test");
const { createTables, initializeSchema, schemaMigrations } = require("./lifecycle.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "church-prefix-query-"));
process.env.STORE_DIR = root;
delete process.env.STORE_LAYOUT;
const { execute } = require("./store.cjs");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const church = "PREFIX00001";
const layout = [
  { module: "membership", name: "people" },
  { module: "membership", name: "settings" },
  { module: "attendance", name: "settings" },
  { module: "attendance", name: "visits" },
].map((table) => ({
  ...table,
  columns: [
    { name: "id", kind: "varchar", pk: true },
    { name: "churchId", kind: "varchar", required: true },
    { name: "people", kind: "varchar" },
    { name: "enabled", kind: "bit" },
  ],
  indexes: [],
}));

const query = (sql, args = [], module = "membership", tx, tenant = church) =>
  execute({ op: "query", church: tenant, module, sql, args, tx });

test("worker SQL resolves logical names without changing columns, aliases, or SQL text", async () => {
  await execute({ op: "create", church, layout });
  const file = path.join(root, church + ".sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .all()
        .map(({ name }) => name),
      [
        "attendance_settings",
        "attendance_visits",
        "manifest",
        "membership_people",
        "membership_settings",
        "schema_migrations",
      ],
    );
  } finally {
    db.close();
  }

  assert.equal(
    (await query('INSERT INTO "people" (id, churchId, people, enabled) VALUES (?, ?, ?, ?)', ["a", church, "name", 1]))
      .changes,
    1,
  );
  await query("INSERT INTO `settings` (id, churchId, people) VALUES (?, ?, ?)", ["a", church, "member setting"]);
  await query(
    "INSERT INTO settings (id, churchId, people) VALUES (?, ?, ?)",
    ["a", church, "attendance setting"],
    "attendance",
  );
  assert.equal(
    (await query("SELECT settings.people FROM settings", [], "attendance")).rows[0].people,
    "attendance setting",
  );

  const joined = await query(`
    SELECT \`people\`.*, "settings".people AS setting, 'it''s from settings; join people; update people' AS statement
    FROM /* join settings */ \`people\` LEFT JOIN -- into people
      settings ON "settings".id = people.id
    WHERE people.people IS DISTINCT FROM 'other'
  `);
  assert.equal(joined.rows[0].people, "name");
  assert.equal(joined.rows[0].setting, "member setting");
  assert.equal(joined.rows[0].statement, "it's from settings; join people; update people");
  assert.equal(joined.types.enabled, "bit");

  const aliases = await query(
    'SELECT "people".people FROM settings people, main.[people] AS settings WHERE people.id = settings.id',
  );
  assert.equal(aliases.rows[0].people, "member setting");
  assert.equal((await query('SELECT main."people".id FROM main."people"')).rows[0].id, "a");
  assert.equal((await query('SELECT people.id FROM (SELECT id FROM "people") AS people')).rows[0].id, "a");
  assert.equal((await query("SELECT p.id FROM (people p INNER JOIN settings s ON p.id = s.id)")).rows[0].id, "a");
  assert.equal((await query("SELECT window.id FROM people window, settings")).rows[0].id, "a");
  assert.equal((await query("SELECT row_number() OVER win AS n FROM people WINDOW win AS ()")).rows[0].n, 1);

  const withSameNames = await query(`
    WITH "people"(id) AS (VALUES ('logical')), membership_people(id) AS (VALUES ('physical'))
    SELECT people.id AS logical, membership_people.id AS physical, original.id AS original
    FROM "people" CROSS JOIN membership_people CROSS JOIN main.people AS original
  `);
  assert.equal(withSameNames.rows[0].logical, "logical");
  assert.equal(withSameNames.rows[0].physical, "physical");
  assert.equal(withSameNames.rows[0].original, "a");
  assert.equal(
    (await query("WITH membership_people(id) AS (VALUES ('shadow')) SELECT people.id FROM people")).rows[0].id,
    "a",
  );

  const { id: tx } = await execute({ op: "begin", church });
  const updated = await query(
    '\ufeffUPDATE OR ABORT "people" SET people = settings.people FROM settings WHERE people.id = settings.id RETURNING upper(people.people) AS label',
    [],
    "membership",
    tx,
  );
  assert.equal(updated.rows[0].label, "MEMBER SETTING");
  const inserted = await query(
    'INSERT INTO `people` (id, churchId, people) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET people = people.people || excluded.people RETURNING "people".people',
    ["a", church, "!"],
    "membership",
    tx,
  );
  assert.equal(inserted.rows[0].people, "member setting!");
  await execute({ op: "commit", church, tx });
  assert.equal(
    (await query("DELETE FROM [people] WHERE people.people = ? RETURNING people.id", ["member setting!"])).rows[0].id,
    "a",
  );

  await assert.rejects(query("SELECT * FROM attendance_settings"), /prohibited|not authorized/);
  await assert.rejects(query("SELECT * FROM membership_settings", [], "attendance"), /prohibited|not authorized/);
  await assert.rejects(query("SELECT * FROM visits"), /no such table/);
  await assert.rejects(query("SELECT * FROM schema_migrations"), /prohibited|not authorized/);
});

test("the first query upgrades a v1 church without a configured layout", async () => {
  const legacy = "PREFIX00002";
  const file = path.join(root, legacy + ".sqlite");
  const prior = new DatabaseSync(file);
  try {
    prior.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    prior.prepare("INSERT INTO manifest VALUES (?, ?)").run(legacy, JSON.stringify(layout));
    createTables(prior, legacy, layout, 1);
    initializeSchema(prior, schemaMigrations.slice(0, 1));
    prior.prepare("INSERT INTO people (id, churchId, people) VALUES (?, ?, ?)").run("legacy", legacy, "preserved");
  } finally {
    prior.close();
  }
  assert.equal(
    (await query("SELECT people.people FROM people", [], "membership", undefined, legacy)).rows[0].people,
    "preserved",
  );
  const upgraded = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(upgraded.prepare("SELECT id FROM membership_people").get().id, "legacy");
    assert.equal(upgraded.prepare("SELECT max(version) AS version FROM schema_migrations").get().version, 2);
  } finally {
    upgraded.close();
  }
});
