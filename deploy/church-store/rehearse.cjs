// Local and demo recovery drill. Never open a running worker's files for writing.
// The optional directory contains just the two synthetic churches from the
// pre-upgrade demo snapshot, copied by the private validation instance.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { createTables, verify, schemaMigrations } = require("./lifecycle.cjs");
const { request } = require("./control.cjs");
const [layoutFile, fixtures] = process.argv.slice(2);
const canonical = JSON.parse(fs.readFileSync(layoutFile, "utf8"));
const church = "l3RKzssk0Ey",
  other = "yLnZZtuftWI";
const root = fs.mkdtempSync(path.join(tmpdir(), "rehearse-"));
const backups = path.join(root, "backups"),
  socket = path.join(root, "restore.sock");
Object.assign(process.env, {
  STORE_DIR: root,
  STORE_LAYOUT: path.resolve(layoutFile),
  STORE_CONTROL: socket,
  STORE_BACKUPS: backups,
  STORE_BACKUP_INTERVAL_MS: "1200",
});
const { execute, startMaintenance } = require("./store.cjs");
const file = (id) => path.join(root, id + ".sqlite");
function read(target, fn) {
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function fixture(id) {
  // The historical demo disk holds two synthetic v1 churches. Verify each
  // recovered file directly, then exercise the current worker with its test IDs.
  const ids = fixtures
    ? read(path.join(fixtures, id + ".sqlite"), (db) => {
        verify(db, id, schemaMigrations.slice(0, 1));
        return db.prepare("SELECT id FROM people WHERE churchId=?").all(id);
      })
    : [{ id: "PERSAMPLE01" }];
  assert(ids.length > 0);
  const layout =
    id === other
      ? canonical
      : canonical
          .filter((t) => !["customFields", "customFieldValues", "churchCustomizations"].includes(t.name))
          .map((t) => ({
            ...t,
            columns: t.columns.filter((c) => !["showIf", "disablePrivateMessages"].includes(c.name)),
          }));
  const db = new DatabaseSync(file(id));
  try {
    db.exec("BEGIN; CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?,?)").run(id, JSON.stringify(layout));
    createTables(db, id, layout);
    const insert = db.prepare("INSERT INTO membership_people (id,churchId) VALUES (?,?)");
    for (const person of ids) insert.run(person.id, id);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
const names = (reason) =>
  fs.readdirSync(path.join(backups, church)).filter((n) => !n.startsWith(".") && n.includes("-" + reason + "-"));
const query = async (id, sql, args = []) =>
  (await execute({ op: "query", module: "membership", church: id, sql, args })).rows;
const people = "SELECT id FROM people ORDER BY id";
const marker = "SELECT value FROM settings WHERE keyName='sqlite-recovery-drill'";
async function main() {
  fixture(church);
  fixture(other);
  const before = read(file(church), (db) => {
    const meta = verify(db, church);
    assert(!meta.layout.some((t) => t.name === "customFields"));
    return db.prepare("SELECT id FROM membership_people ORDER BY id").all();
  });
  assert(before.length > 0);
  startMaintenance();
  await query(church, "SELECT id FROM customFields LIMIT 0");
  assert.deepEqual(await query(church, people), before);
  const peer = await query(other, people);
  assert(peer.length > 0);
  assert.equal(names("pre-upgrade").length, 1);
  assert.equal(
    read(file(church), (db) => verify(db, church).layout.length),
    canonical.length,
  );
  await query(church, "INSERT INTO settings (id,churchId,keyName,value) VALUES (?,?,'sqlite-recovery-drill','saved')", [
    "SAMPLE00001",
    church,
  ]);
  let saved;
  for (let i = 0; i < 100 && !saved; i++) {
    await delay(150);
    saved = names("periodic").find((n) =>
      read(
        path.join(backups, church, n),
        (db) =>
          db.prepare("SELECT value FROM membership_settings WHERE keyName='sqlite-recovery-drill'").get()?.value ===
          "saved",
      ),
    );
  }
  assert(saved, "No verified scheduled backup");
  await query(church, "UPDATE settings SET value='changed' WHERE keyName='sqlite-recovery-drill'");
  assert.equal((await query(church, marker))[0].value, "changed");
  const { id } = await execute({ op: "begin", church: other });
  const result = await request(socket, church, saved);
  assert(result.previous && names("pre-restore").includes(result.previous));
  assert.deepEqual(
    (await execute({ op: "query", church: other, tx: id, module: "membership", sql: people, args: [] })).rows,
    peer,
  );
  await execute({ op: "commit", church: other, tx: id });
  assert.equal((await query(church, marker))[0].value, "saved");
  assert.deepEqual(await query(church, people), before);
  console.log("Passed schema upgrade, periodic WAL backup, live restore and independent tenant transaction");
}
main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
