import bcrypt from "bcryptjs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { registerLanguage } from "../shared-trial/language.mjs";

const digest = key => createHash("sha256").update(key).digest("hex");

function transaction(file, action) {
  const db = new DatabaseSync(file);
  try {
    registerLanguage(db);
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function grant(db, id, role) {
  db.prepare("INSERT INTO roleMembers (id, churchId, roleId, userId, dateAdded) VALUES (?, '0', ?, ?, CURRENT_TIMESTAMP)")
    .run(randomBytes(8).toString("base64url"), role, id);
}

export function provision(file, id, email) {
  return transaction(file, db => {
    const role = db.prepare("SELECT id FROM roles WHERE churchId='0' AND name='Server Admins'").get();
    if (!role) throw Error("Missing administrator role");
    const members = db.prepare("SELECT userId FROM roleMembers WHERE roleId=? AND churchId='0'").all(role.id);
    if (id === "--setup") {
      if (members.length || db.prepare("SELECT 1 FROM users LIMIT 1").get()) throw Error("Setup requires an empty installation");
      const key = randomBytes(32).toString("hex");
      db.exec("CREATE TABLE IF NOT EXISTS localOwnerSetup (digest TEXT PRIMARY KEY, expires INTEGER); DELETE FROM localOwnerSetup");
      db.prepare("INSERT INTO localOwnerSetup VALUES (?, ?)").run(digest(key), Date.now() + 1800000);
      return key;
    }
    if (!db.prepare("SELECT 1 FROM users WHERE id=? COLLATE BINARY AND email=?").get(id, email)) throw Error("Unknown account");
    if (!members.some(m => m.userId === id)) grant(db, id, role.id);
    db.exec("DROP TABLE IF EXISTS localOwnerSetup");
    return "Server access granted. Sign in again to refresh permissions.";
  });
}

// Only the standalone SQLite launcher wires this into registration. A public
// registration cannot consume the link or race the owner for the grant.
export function claim(file, id, key) {
  return transaction(file, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='localOwnerSetup'").get()) return false;
    if (!db.prepare("DELETE FROM localOwnerSetup WHERE digest=? AND expires>?").run(digest(key), Date.now()).changes) return false;
    const role = db.prepare("SELECT id FROM roles WHERE churchId='0' AND name='Server Admins'").get();
    if (!role || db.prepare("SELECT 1 FROM roleMembers WHERE roleId=? AND churchId='0'").get(role.id)) return false;
    grant(db, id, role.id);
    return true;
  });
}

// Local Docker operator only. Never accept a password via argv or environment.
export function resetPassword(file, email, password) {
  if (!email?.includes("@") || password.length < 12 || Buffer.byteLength(password) > 72 || /[\r\n\0]/.test(password))
    throw Error("Provide the registered email and a 12–72 byte password on stdin");
  const hash = bcrypt.hashSync(password, 12);
  transaction(file, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='localPasswordChange'").get())
      throw Error("Start the updated API before resetting passwords");
    const changed = db.prepare(`UPDATE users SET password=?, authGuid=NULL, verificationCode=NULL,
      verificationExpires=NULL, verificationAttempts=0 WHERE email=? COLLATE NOCASE`).run(hash, email);
    if (changed.changes !== 1) throw Error("Expected one matching account");
  });
}
