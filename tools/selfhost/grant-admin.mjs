// Owner-only local action. Require both the verified account ID and email.
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { statSync } from "node:fs";
import assert from "node:assert/strict";
import { registerLanguage } from "../shared-trial/language.mjs";

const [id, email] = process.argv.slice(2);
assert(/^[A-Za-z0-9_-]{11}$/.test(id) && email?.includes("@"), "Expected user ID and email");
const file = resolve(process.env.API_SQLITE_HOME || ".storage", "shared.sqlite");
assert(statSync(file).isFile());
const db = new DatabaseSync(file);
try {
  registerLanguage(db);
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  assert(db.prepare("SELECT 1 FROM users WHERE id=? COLLATE BINARY AND email=?").get(id, email), "Unknown account");
  const role = db.prepare("SELECT id FROM roles WHERE churchId='0' AND name='Server Admins'").get();
  assert(role, "Missing administrator role");
  if (!db.prepare("SELECT 1 FROM roleMembers WHERE userId=? AND roleId=? AND churchId='0'").get(id, role.id)) {
    db.prepare("INSERT INTO roleMembers (id, churchId, roleId, userId, dateAdded) VALUES (?, '0', ?, ?, CURRENT_TIMESTAMP)")
      .run(randomBytes(8).toString("base64url"), role.id, id);
  }
  db.exec("COMMIT");
  console.log("Server access granted. Sign in again to refresh permissions.");
} finally {
  db.close();
}
