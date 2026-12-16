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

test("Changed Unicode rules rebuild indexes or refuse conflicting accounts without partial changes", () =>
  probe((db) => {
    upgrade(db);
    db.function("shared_email_key", { deterministic: true }, (x) => x);
    db.exec(
      "UPDATE directoryIdentityVersion SET signature='previous';INSERT INTO users(id,email) VALUES ('u1','É@example.org'),('u2','E\u0301@example.org')",
    );
    assert.throws(() => upgrade(db), /unique/i);
    assert.equal(db.prepare("SELECT signature FROM directoryIdentityVersion").get().signature, "previous");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM users").get().n, 2);
    db.function("shared_email_key", { deterministic: true }, (x) => x);
    db.exec("DELETE FROM users WHERE id='u2'");
    upgrade(db);
    assert.notEqual(db.prepare("SELECT signature FROM directoryIdentityVersion").get().signature, "previous");
    assert.equal(
      db.prepare("SELECT id FROM users WHERE shared_email_key(email)=shared_email_key(?)").get("é@example.org").id,
      "u1",
    );
    db.exec("DROP INDEX shared_users_email");
    assert.throws(() => upgrade(db), /Missing or modified/);
  }));
test("v5 placement upgrade indexes case-insensitive probes without changing stored IDs", () =>
  probe((db) => {
    upgrade(db);
    db.exec(`DROP INDEX shared_placement_nocase; DROP INDEX shared_role_lookup;
      DELETE FROM directoryMigrations WHERE version=6;
      PRAGMA user_version=5;
      INSERT INTO demoChurchStorage(churchId,engine) VALUES('ABcd','sqlite2')`);
    const sql = "SELECT churchId,engine FROM demoChurchStorage WHERE churchId COLLATE NOCASE=?";
    const plan = () => db.prepare("EXPLAIN QUERY PLAN " + sql).get("abcd").detail;
    assert.match(plan(), /SCAN/);
    upgrade(db);
    assert.match(plan(), /SEARCH .*shared_placement_nocase/);
    assert.equal(db.prepare(sql).get("abcd").churchId, "ABcd");
    const rolePlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT churchId FROM demoOwnedRoutes WHERE kind='roleUser' AND entityId=?")
      .get("u1");
    assert.match(rolePlan.detail, /SEARCH .*shared_role_lookup/);
  }));
