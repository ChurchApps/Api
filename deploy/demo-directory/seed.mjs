import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { copy } from "../../tools/shared-trial/copy.mjs";
import { upgrade, latest } from "../../tools/shared-trial/schema.mjs";
assert(
  process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.AWS_REGION === "us-east-2",
);
process.umask(0o077);
const file = join(process.argv[2], "shared.sqlite");
assert(!existsSync(file));
const db = new DatabaseSync(file);
let phase = "start";
try {
  db.exec("BEGIN IMMEDIATE");
  const captured = [];
  const stats = await copy(db, true, (p) => (phase = p), captured);
  db.exec("PRAGMA user_version=1;COMMIT");
  phase = "upgrade";
  const layout = upgrade(db);
  for (const t of captured) {
    const published = layout.find((p) => p.name === t.name && p.module === t.module);
    assert(published && t.columns.every((c) => published.columns.some((p) => p.kind === c.kind && p.name === c.name)));
  }
  phase = "ownership";
  const missing = db
    .prepare(
      "SELECT COUNT(*) n FROM churches c LEFT JOIN demoChurchStorage s ON c.id=s.churchId COLLATE BINARY WHERE coalesce(s.engine,'')!='sqlite2'",
    )
    .get().n;
  assert.equal(missing, 0);
  assert.equal(
    db.prepare("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1").get().newChurchEngine,
    "sqlite2",
  );
  const invalid = db
    .prepare("SELECT count(*) n FROM users WHERE email IS NOT NULL AND email<>'' AND shared_email_key(email) IS NULL")
    .get().n;
  assert.equal(invalid, 0);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  console.log("Verified seed", JSON.stringify({ ...stats, version: latest, missing, invalid }));
} catch (e) {
  console.error("Directory seed failed", phase, e.code ?? e.name);
  process.exitCode = 1;
} finally {
  db.close();
}
