import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { upgrade, latest } from "./schema.mjs";
import baseline from "./directory-v1.json" with { type: "json" };
function probe(fn) {
  const db = new DatabaseSync(":memory:");
  try {
    fn(db);
  } finally {
    db.close();
  }
}
test("Empty directory starts offline, opens twice and detects altered history", () =>
  probe((db) => {
    const layout = upgrade(db);
    assert(layout.length >= 134);
    assert.deepEqual(upgrade(db), layout);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, latest);
    db.exec("UPDATE directoryMigrations SET digest='edited' WHERE version=2");
    assert.throws(() => upgrade(db), /changed/);
  }));
test("Refuse unknown, newer and unrelated tenant databases", () => {
  for (const s of ["CREATE TABLE people(id)", "PRAGMA user_version=1000", "PRAGMA user_version=1"])
    probe((db) => {
      db.exec(s);
      assert.throws(() => upgrade(db));
      assert.equal(db.isTransaction, false);
    });
});
test("Dormant v1 upgrade rolls back entirely on collision, then retries", () =>
  probe((db) => {
    for (const s of baseline) db.exec(s);
    db.exec("PRAGMA user_version=1");
    const insert = db.prepare("INSERT INTO users(id,email) VALUES (?,?)");
    insert.run("1", "José@example.org");
    insert.run("2", "Jose\u0301@example.org");
    assert.throws(() => upgrade(db), /unique/i);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
    assert(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='directoryMigrations'").get());
    db.exec("DELETE FROM users WHERE id='2'");
    upgrade(db);
    assert.equal(db.prepare("SELECT email FROM users").get().email, "José@example.org");
  }));
