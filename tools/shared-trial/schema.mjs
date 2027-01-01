import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import baseline from "./directory-v1.json" with { type: "json" };
import tenants from "./tenants-v1.json" with { type: "json" };
import {
  registerLanguage,
  identityIndexSql,
  identityValidationSql,
  v3IdentityIndexSql,
  v3IdentityValidationSql,
} from "./language.mjs";

export const pendingDevices = "(churchId IS NULL OR churchId IN ('', '0'))";
export const subDomainConflict = "Church or site subdomain unavailable";

const siteIndex = `CREATE INDEX shared_site_domain_key ON demoOwnedRoutes (shared_domain_key(routeKey)) WHERE kind='site'`;
const siteOwnsDomain = `EXISTS (SELECT 1 FROM demoOwnedRoutes WHERE kind='site' AND shared_domain_key(routeKey)=shared_domain_key(NEW.subDomain))`;
const churchOwnsDomain = `EXISTS (SELECT 1 FROM churches WHERE archivedDate IS NULL AND shared_domain_key(subDomain)=shared_domain_key(NEW.routeKey))`;
const rejectDomainConflict = `BEGIN SELECT RAISE(ABORT, '${subDomainConflict}'); END`;

// The first shared trial used user_version=1 and no manifest. Never edit a
// published step in place. Every statement and its receipt commit together.
const steps = [
  baseline,
  [
    "CREATE TABLE directoryMigrations(version INTEGER PRIMARY KEY, digest TEXT NOT NULL, appliedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE IF NOT EXISTS demoChurchStorage(churchId TEXT PRIMARY KEY,engine TEXT NOT NULL,assignedAt DATETIME DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE IF NOT EXISTS demoStorageSettings(id INTEGER PRIMARY KEY,newChurchEngine TEXT NOT NULL)",
    "INSERT OR IGNORE INTO demoStorageSettings(id,newChurchEngine) VALUES(1,'sqlite2')",
    "CREATE TABLE IF NOT EXISTS demoOwnedRoutes(kind TEXT,routeKey TEXT,entityId TEXT,churchId TEXT NOT NULL,PRIMARY KEY(kind,routeKey))",
    "CREATE TABLE IF NOT EXISTS demoPublicOwners(kind TEXT,resourceId TEXT,churchId TEXT NOT NULL,PRIMARY KEY(kind,resourceId))",
    "CREATE TABLE directoryLayouts(version INTEGER PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)))",
    "INSERT INTO directoryLayouts VALUES(1,?)",
  ],
  [...v3IdentityIndexSql, ...v3IdentityValidationSql],
  ["CREATE TABLE directoryIdentityVersion(id INTEGER PRIMARY KEY CHECK(id=1), signature TEXT NOT NULL)"],
  [
    `CREATE TABLE IF NOT EXISTS devices (
      id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL,
      appName TEXT COLLATE NOCASE, deviceId TEXT COLLATE NOCASE, churchId TEXT COLLATE NOCASE CHECK ${pendingDevices},
      personId TEXT COLLATE NOCASE, fcmToken TEXT COLLATE NOCASE, label TEXT COLLATE NOCASE,
      registrationDate DATETIME, lastActiveDate DATETIME, deviceInfo TEXT COLLATE NOCASE, admId TEXT COLLATE NOCASE,
      pairingCode TEXT COLLATE NOCASE, ipAddress TEXT COLLATE NOCASE, contentType TEXT COLLATE NOCASE,
      contentId TEXT COLLATE NOCASE, secret TEXT COLLATE NOCASE, status JSON_TEXT
    )`,
    "CREATE INDEX IF NOT EXISTS shared_devices_deviceId ON devices(deviceId)",
    "CREATE INDEX IF NOT EXISTS shared_devices_pairingCode ON devices(pairingCode)",
  ],
  // The router checks case-insensitively, then verifies the canonical spelling.
  // The binary primary key on a fresh registry cannot serve that lookup.
  [
    "CREATE INDEX shared_placement_nocase ON demoChurchStorage(churchId COLLATE NOCASE)",
    "CREATE INDEX shared_role_lookup ON demoOwnedRoutes(entityId,kind,churchId)",
  ],
  [
    "DROP INDEX IF EXISTS shared_users_email",
    "DROP INDEX IF EXISTS shared_churches_subDomain",
    "DROP TRIGGER IF EXISTS shared_users_email_insert",
    "DROP TRIGGER IF EXISTS shared_users_email_update",
    "DROP TRIGGER IF EXISTS shared_churches_subDomain_insert",
    "DROP TRIGGER IF EXISTS shared_churches_subDomain_update",
    ...identityIndexSql,
    ...identityValidationSql,
    siteIndex,
    `CREATE TRIGGER shared_church_site_insert BEFORE INSERT ON churches
     WHEN NEW.archivedDate IS NULL AND ${siteOwnsDomain}
     ${rejectDomainConflict}`,
    `CREATE TRIGGER shared_church_site_update BEFORE UPDATE OF subDomain, archivedDate ON churches
     WHEN NEW.archivedDate IS NULL AND (OLD.archivedDate IS NOT NULL OR NEW.subDomain COLLATE BINARY IS NOT OLD.subDomain)
       AND ${siteOwnsDomain}
     ${rejectDomainConflict}`,
    `CREATE TRIGGER shared_site_church_insert BEFORE INSERT ON demoOwnedRoutes
     WHEN NEW.kind='site' AND ${churchOwnsDomain}
     ${rejectDomainConflict}`,
    `CREATE TRIGGER shared_site_church_update BEFORE UPDATE OF kind, routeKey ON demoOwnedRoutes
     WHEN NEW.kind='site' AND (OLD.kind<>'site' OR NEW.routeKey COLLATE BINARY IS NOT OLD.routeKey)
       AND ${churchOwnsDomain}
     ${rejectDomainConflict}`,
  ],
  [
    "CREATE TABLE assignmentLocks(lockKey TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, owner TEXT NOT NULL, expiresAt INTEGER NOT NULL)",
  ],
  // Commons song scores, loaded by POST /commons/admin/song-scores. The reasoning stays in the content repo's JSON.
  // agreement is NULL when the song teaches nothing to compare.
  [
    "CREATE TABLE songDoctrineScores(songId TEXT COLLATE NOCASE NOT NULL, denominationKey TEXT COLLATE NOCASE NOT NULL, agreement INTEGER, substance INTEGER NOT NULL, PRIMARY KEY(songId, denominationKey))",
    "CREATE INDEX idx_commons_songDoctrineScores_denomination ON songDoctrineScores(denominationKey, agreement)",
    "CREATE TABLE songSingabilityScores(songId TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, score REAL NOT NULL, lowReliability BIT NOT NULL DEFAULT 0)",
    "CREATE INDEX idx_commons_songSingabilityScores_score ON songSingabilityScores(score)",
  ],
];
export const latest = steps.length;
const digest = (v) =>
  createHash("sha256")
    .update(JSON.stringify([steps[v - 1], v === 2 ? tenants : null]))
    .digest("hex");
export function upgrade(db) {
  registerLanguage(db);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
  try {
    const start = db.prepare("PRAGMA user_version").get().user_version;
    assert(start >= 0 && start <= latest, "Unsupported shared schema");
    if (start === 0) assert(!db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get(), "Unversioned nonempty file");
    if (start > 0) {
      for (const [table, column] of [
        ["users", "email"],
        ["churches", "subDomain"],
        ["userChurches", "userId"],
        ["userMfa", "userId"],
      ])
        assert(
          db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, column),
          "Unexpected directory schema",
        );
    }
    if (start >= 2) {
      const history = db.prepare("SELECT * FROM directoryMigrations ORDER BY version").all();
      assert.equal(history.length, start - 1);
      for (const [i, row] of history.entries()) {
        assert.equal(row.version, i + 2);
        assert.equal(row.digest, digest(row.version), "Shared migration was changed");
      }
    }
    for (let v = start + 1; v <= latest; v++) {
      // Version 7 replaces every version 3 object in the same transaction. The
      // obsolete global church index cannot be built on newly imported archives.
      for (const sql of v === 3 ? [] : steps[v - 1]) {
        if (v === 2 && sql.startsWith("INSERT INTO directoryLayouts")) db.prepare(sql).run(JSON.stringify(tenants));
        else db.exec(sql);
      }
      if (v >= 2) db.prepare("INSERT INTO directoryMigrations(version,digest) VALUES(?,?)").run(v, digest(v));
      db.exec("PRAGMA user_version=" + v);
    }
    // The JS functions behind SQLite expression indexes use ICU, NFC and IDNA.
    // Rebuild atomically under the new rules. A duplicate aborts the entire open.
    const signature = JSON.stringify({
      algorithm: 2,
      icu: process.versions.icu,
      unicode: process.versions.unicode,
      idna: process.versions.ada,
    });
    const previous = db.prepare("SELECT signature FROM directoryIdentityVersion WHERE id=1").get();
    for (const statement of [...identityIndexSql, siteIndex]) {
      const name = /^CREATE (?:UNIQUE )?INDEX (shared_\w+) ON /.exec(statement)[1];
      assert.equal(
        db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(name)?.sql,
        statement,
        "Missing or modified identity index",
      );
      if (previous?.signature !== signature) db.exec('REINDEX "' + name + '"');
    }
    if (previous?.signature !== signature)
      db.prepare("INSERT OR REPLACE INTO directoryIdentityVersion VALUES(1,?)").run(signature);
    const layout = JSON.parse(db.prepare("SELECT body FROM directoryLayouts WHERE version=1").get().body);
    assert.deepEqual(layout, tenants, "Tenant schema drift");
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    db.exec("COMMIT");
    return layout;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
