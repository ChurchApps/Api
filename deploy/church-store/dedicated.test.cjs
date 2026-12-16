const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { upgrade, exercise } = require("./prod/inactive/dedicated.cjs");
const life = require("./lifecycle.cjs");
const layout = require("../../tools/shared-trial/tenants-v1.json");
const pilot = "2ZSd14aDYE4",
  ironwood = "Hchi650pfrH";

function fixture(t, church) {
  const root = fs.mkdtempSync("/tmp/church-dedicated-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = church === pilot ? 1 : 2;
  const file = path.join(root, church + ".sqlite");
  const backups = path.join(root, "backups");
  const db = new DatabaseSync(file);
  life.beginNewChurch(db);
  db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
  db.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
  life.createTables(db, church, layout, version);
  life.initializeSchema(db, life.schemaMigrations.slice(0, version));
  db.prepare(
    "INSERT INTO " + life.physical("membership", "people", version) + "(id,churchId,firstName) VALUES(?,?,?)",
  ).run("test", church, "李");
  db.exec("COMMIT");
  db.close();
  return { root, file, backups };
}

for (const church of process.env.HISTORICAL ? [pilot, ironwood] : [ironwood]) {
  test(
    "dedicated migration preserves every table, row and original inode from v" + (church === pilot ? 1 : 2),
    async (t) => {
      const { root, file, backups } = fixture(t, church);
      const ino = fs.statSync(file).ino;
      let prefix;
      if (church === pilot) {
        const historical = path.join(root, "historical.cjs");
        fs.copyFileSync(process.env.HISTORICAL, historical);
        fs.copyFileSync(path.join(__dirname, "s3-backup.cjs"), path.join(root, "s3-backup.cjs"));
        prefix = require(historical).schemaMigrations[1];
      }
      assert(await upgrade(life, file, church, layout, backups, prefix));
      assert.equal(await upgrade(life, file, church, layout, backups, prefix), false);
      assert.equal(fs.statSync(file).ino, ino);
      const db = new DatabaseSync(file, { readOnly: true });
      assert.equal(life.verify(db, church).version, 3);
      assert.equal(db.prepare("SELECT firstName FROM membership_people").get().firstName, "李");
      db.close();
      const copies = fs.readdirSync(path.join(backups, church));
      assert.equal(copies.length, 1);
      assert.match(copies[0], /-pre-upgrade-/);
      const copy = new DatabaseSync(path.join(backups, church, copies[0]), { readOnly: true });
      assert.equal(life.verify(copy, church).version, church === pilot ? 1 : 2);
      copy.close();
      const before = process.env;
      try {
        process.env = {
          ...before,
          STORE_DIR: root,
          STORE_LAYOUT: path.resolve(__dirname, "../../tools/shared-trial/tenants-v1.json"),
          STORE_INDEX_PHASE: "all",
        };
        delete require.cache[require.resolve("./store.cjs")];
        await exercise(life, require("./store.cjs").execute, church, layout);
      } finally {
        process.env = before;
        delete require.cache[require.resolve("./store.cjs")];
      }
    },
  );
}

test("the pilot rejects missing conversion code without modifying its v1 database", async (t) => {
  const { file, backups } = fixture(t, pilot);
  await assert.rejects(upgrade(life, file, pilot, layout, backups));
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(life.verify(db, pilot).version, 1);
  db.close();
});

test("rollback includes the original schema when the migration unexpectedly changes data", async (t) => {
  const { file, backups } = fixture(t, ironwood);
  const steps = life.schemaMigrations.slice();
  steps[2] = {
    ...steps[2],
    up(ctx) {
      life.schemaMigrations[2].up(ctx);
      ctx.db.exec("DELETE FROM membership_people");
    },
  };
  await assert.rejects(
    upgrade({ ...life, schemaMigrations: steps }, file, ironwood, layout, backups),
    /Unexpected row changes/,
  );
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(life.verify(db, ironwood).version, 2);
  assert.equal(db.prepare("SELECT firstName FROM membership_people").get().firstName, "李");
  db.close();
});
