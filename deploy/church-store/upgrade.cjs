// Run offline only. The live SQL authorizer deliberately denies DDL and manifest access.
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { createTables, physical, physicalVersion } = require("./lifecycle.cjs");
const names = ["churchCustomizations", "customFieldValues", "customFields"];

function upgrade(file, layout) {
  assert.deepEqual(layout.map((t) => t.name).sort(), names);
  assert.ok(layout.every((t) => t.module === "membership" && t.columns.some((c) => c.name === "id" && c.pk)));
  const church = path.basename(file, ".sqlite");
  assert.match(church, /^[A-Za-z0-9_-]{11}$/);
  assert.ok(fs.lstatSync(file).isFile());
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const manifest = db.prepare("select church, layout from manifest").all();
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0].church, church);
    const version = physicalVersion(db);
    const membership = (name) => physical("membership", name, version);
    const current = JSON.parse(manifest[0].layout);
    const missing = layout.filter((t) => !current.some((c) => c.name === t.name && c.module === t.module));
    let changes = missing.length;
    for (const [table, name, type, kind] of [
      ["people", "disablePrivateMessages", "INTEGER", "bit"],
      ["questions", "showIf", "TEXT COLLATE NOCASE", "varchar"],
    ]) {
      const t = current.find((c) => c.module === "membership" && c.name === table);
      if (t && !t.columns.some((c) => c.name === name)) {
        db.exec('ALTER TABLE "' + membership(table) + '" ADD COLUMN "' + name + '" ' + type);
        t.columns.push({ name, kind });
        changes++;
      }
    }
    if (missing.length) {
      // Pilot files were created empty and the API only writes the unified tables.
      // Do not mask any imported legacy definitions with empty replacements.
      if (missing.some((t) => t.name === "customFields") && current.some((t) => t.name === "personFields")) {
        assert.equal(
          db.prepare("select count(*) n from " + membership("personFields")).get().n,
          0,
          "Legacy person fields need conversion",
        );
      }
      createTables(db, church, missing, version);
    }
    if (changes) {
      assert.equal(
        db.prepare("update manifest set layout=? where church=?").run(JSON.stringify(current.concat(missing)), church)
          .changes,
        1,
      );
    }
    for (const name of names) db.prepare('select churchId from "' + membership(name) + '" limit 0').all();
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    db.exec("COMMIT");
    return changes;
  } finally {
    db.close();
  }
}
if (require.main === module) {
  const root = "/mnt/church-data";
  const layout = JSON.parse(fs.readFileSync(path.join(__dirname, "layout.json"), "utf8"));
  const { uid, gid } = fs.statSync(root);
  assert.ok(uid > 0 && gid > 0);
  process.setgroups([]);
  process.setgid(gid);
  process.setuid(uid);
  let updated = 0;
  const files = fs.readdirSync(root).filter((name) => name.endsWith(".sqlite"));
  assert.ok(files.length > 0);
  for (const name of files) {
    if (upgrade(path.join(root, name), layout) > 0) updated++;
  }
  console.log("Verified " + files.length + " files and upgraded " + updated);
}
module.exports = { upgrade };
