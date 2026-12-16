import { demoTenantLayout } from "../../src/shared/infrastructure/demo/demoTenantLayout.ts";
// Operate on downloaded copies only. Never print row values or connection details.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { upgrade, latest } from "../../tools/shared-trial/schema.mjs";

export async function restoreDirectory(snapshot, temp) {
  assert.equal(snapshot.ServerSideEncryption, "AES256");
  assert.equal(snapshot.VersionId, undefined);
  const data = await snapshot.Body.transformToByteArray();
  assert.equal(createHash("sha256").update(data).digest("base64"), snapshot.ChecksumSHA256);
  const work = mkdtempSync(join(temp, "directory-"));
  try {
    const file = join(work, "shared.sqlite");
    writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(file);
    try {
      const layout = demoTenantLayout(upgrade(db));
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, latest);
      assert.equal(db.prepare("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1").get().newChurchEngine, "sqlite2");
      const assignments = db.prepare(`SELECT c.id churchId, s.engine, unixepoch(s.assignedAt)*1000 AS since,
        c.archivedDate IS NULL AS active FROM churches c LEFT JOIN demoChurchStorage s
        ON s.churchId=c.id COLLATE BINARY ORDER BY c.id`).all();
      assert(assignments.length && assignments.every(row => row.engine === "sqlite2"));
      assert.equal(db.prepare("SELECT COUNT(*) n FROM demoChurchStorage").get().n, assignments.length);
      const links = db.prepare(`SELECT COUNT(*) n FROM userChurches l JOIN users u ON u.id=l.userId
        JOIN churches c ON c.id=l.churchId WHERE c.archivedDate IS NULL AND l.personId IS NOT NULL`).get().n;
      assert(links > 0);
      return { assignments, layout, links };
    } finally {
      db.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
