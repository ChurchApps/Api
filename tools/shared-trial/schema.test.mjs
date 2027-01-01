import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { upgrade, latest } from "./schema.mjs";
import { v3IdentityIndexSql, v3IdentityValidationSql } from "./language.mjs";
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

test("Copied archives retain overlapping and malformed values while only active churches claim routes", () =>
  probe((db) => {
    for (const s of baseline) db.exec(s);
    db.exec(`PRAGMA user_version=1;
      INSERT INTO churches(id,subDomain,archivedDate) VALUES
        ('live','Existing',NULL),('old','eXisting','2025-01-01'),('older','Existing','2024-01-01'),
        ('broken','bad subdomain','2024-01-01'),('another','available','2024-01-01');
      INSERT INTO users(id,email) VALUES('u','legacy@email-');`);
    upgrade(db);
    assert.deepEqual(db.prepare("SELECT id,subDomain FROM churches ORDER BY id").all().map((row) => [row.id, row.subDomain]), [
      ["another", "available"], ["broken", "bad subdomain"], ["live", "Existing"], ["old", "eXisting"], ["older", "Existing"],
    ]);
    assert.equal(db.prepare("SELECT id FROM users WHERE shared_email_lookup_key(email)=shared_email_lookup_key(?)").get("LEGACY@EMAIL-").id, "u");
    assert.throws(() => db.exec("UPDATE churches SET archivedDate=NULL WHERE id='old'"), /UNIQUE/);
    assert.throws(() => db.exec("UPDATE churches SET archivedDate=NULL WHERE id='broken'"), /Invalid churches/);
    db.exec("UPDATE churches SET archivedDate='2026-01-01' WHERE id='live'; UPDATE churches SET archivedDate=NULL WHERE id='old'");
    assert.equal(db.prepare("SELECT id FROM churches WHERE archivedDate IS NULL AND shared_domain_key(subDomain)=?").get("existing").id, "old");
    assert.equal(db.prepare("SELECT archivedDate FROM churches WHERE id='older'").get().archivedDate, "2024-01-01");
    db.exec("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES('site','AVAILABLE','old','s1')");
    assert.throws(() => db.exec("UPDATE churches SET archivedDate=NULL WHERE id='another'"), /subdomain unavailable/i);
    assert.throws(() => db.exec("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES('site','Existing','old','s2')"), /subdomain unavailable/i);
    assert.throws(() => db.exec("UPDATE demoOwnedRoutes SET routeKey='EXISTING' WHERE entityId='s1'"), /subdomain unavailable/i);
    assert.equal(db.prepare("SELECT archivedDate FROM churches WHERE id='another'").get().archivedDate, "2024-01-01");
  }));

test("Changed Unicode rules rebuild indexes or refuse conflicting accounts without partial changes", () =>
  probe((db) => {
    upgrade(db);
    db.function("shared_email_lookup_key", { deterministic: true }, (x) => x);
    db.exec(
      "UPDATE directoryIdentityVersion SET signature='previous';INSERT INTO users(id,email) VALUES ('u1','É@example.org'),('u2','E\u0301@example.org')",
    );
    assert.throws(() => upgrade(db), /unique/i);
    assert.equal(db.prepare("SELECT signature FROM directoryIdentityVersion").get().signature, "previous");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM users").get().n, 2);
    db.function("shared_email_lookup_key", { deterministic: true }, (x) => x);
    db.exec("DELETE FROM users WHERE id='u2'");
    upgrade(db);
    assert.notEqual(db.prepare("SELECT signature FROM directoryIdentityVersion").get().signature, "previous");
    assert.equal(
      db.prepare("SELECT id FROM users WHERE shared_email_lookup_key(email)=shared_email_lookup_key(?)").get("é@example.org").id,
      "u1",
    );
    db.exec("DROP INDEX shared_users_email");
    assert.throws(() => upgrade(db), /Missing or modified/);
  }));
test("v5 placement upgrade indexes case-insensitive probes without changing stored IDs", () =>
  probe((db) => {
    upgrade(db);
    db.exec(`DROP INDEX shared_users_email; DROP INDEX shared_churches_subDomain;
      DROP TRIGGER shared_users_email_insert; DROP TRIGGER shared_users_email_update;
      DROP TRIGGER shared_churches_subDomain_insert; DROP TRIGGER shared_churches_subDomain_update;
      DROP TRIGGER shared_site_church_insert; DROP TRIGGER shared_site_church_update;
      DROP TRIGGER shared_church_site_insert; DROP TRIGGER shared_church_site_update;
      DROP INDEX shared_site_domain_key;
      DROP INDEX shared_placement_nocase; DROP INDEX shared_role_lookup;
      DROP TABLE assignmentLocks; DROP TABLE songDoctrineScores; DROP TABLE songSingabilityScores;
      DELETE FROM directoryMigrations WHERE version>=6;
      PRAGMA user_version=5;
      INSERT INTO demoChurchStorage(churchId,engine) VALUES('ABcd','sqlite2')`);
    for (const sql of [...v3IdentityIndexSql, ...v3IdentityValidationSql]) db.exec(sql);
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
