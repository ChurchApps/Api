import { claim } from "./owner.mjs";
// Run the HTTP API and both SQLite workers in one process. No public worker port.
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { upgrade } from "../shared-trial/schema.mjs";
import { directory } from "../../deploy/demo-directory/service.mjs";
const env = process.env;
assert(!env.AWS_LAMBDA_FUNCTION_NAME && !env.AWS_EXECUTION_ENV, "Use a standalone process");
assert(!Object.keys(env).some(k => (/CONNECTION_STRING$|^STORE_(?!API_URL)|^MYSQL_|^CHURCH_STORE_|^(DEMO|PROD)_DIRECTORY_SQLITE$/.test(k) || k === "DATABASE_URL") && env[k]), "Cannot mix self-hosted SQLite with existing database or cloud worker settings");
process.umask(0o077);
const home = resolve(env.API_SQLITE_HOME || ".storage");
const keys = resolve(env.API_KEYS_DIR || join(home, "keys"));
const file = join(home, "shared.sqlite");
const churches = join(home, "churches");
const content = resolve("content");
for (const dir of [home, keys, churches]) {
  assert(!((dir + "/").startsWith(content + "/")), "Data directory must be outside the content directory");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assert(lstatSync(dir).isDirectory(), "Expected a private data directory");
}
mkdirSync(content, { recursive: true, mode: 0o700 });
const fresh = !existsSync(file);
if (fresh) assert(!readdirSync(churches).some(f => !f.startsWith(".")) && !existsSync(file + "-wal"), "Missing shared directory. Restore it before starting");
else assert(lstatSync(file).isFile() && lstatSync(file).size > 0, "Expected a nonempty directory database");

Object.assign(env, {
  TZ: "UTC", ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: churches,
  STORE_LAYOUT: resolve("tools/shared-trial/tenants-v1.json"), FILE_STORE: "disk",
  CONTENT_ROOT: env.CONTENT_ROOT || "http://localhost:" + (env.PORT || env.SERVER_PORT || "8084") + "/content",
  AWS_EC2_METADATA_DISABLED: "true"
});
const { execute, startMaintenance } = await import("../../deploy/church-store/store.cjs");
startMaintenance(); // Exclusive volume lock, migrations on open, local church snapshots.

function secret(name, bytes, variable) {
  const path = join(keys, name);
  if (fresh && !existsSync(path)) {
    writeFileSync(path, env[variable] || randomBytes(bytes).toString("hex"), { mode: 0o600, flag: "wx", flush: true });
  }
  const stat = lstatSync(path);
  assert(stat.isFile() && !(stat.mode & 0o077), "Secrets require private files");
  const value = readFileSync(path, "utf8").trim();
  if (env[variable] && env[variable] !== value) throw Error(variable + " does not match the persistent key");
  assert(name === "jwt" ? value.length >= 32 : value.length === 32 && Buffer.byteLength(value) === 32, "Invalid key length");
  return value;
}
env.JWT_SECRET = secret("jwt", 32, "JWT_SECRET");
env.ENCRYPTION_KEY = secret("encryption", 16, "ENCRYPTION_KEY");

const initial = fresh ? file + ".init" : file;
assert(!fresh || !existsSync(initial), "Incomplete database initialization. Inspect shared.sqlite.init");
const db = new DatabaseSync(initial);
let layout;
try {
  layout = upgrade(db);
  // Rotate only the affected user's sessions, in the same transaction as the
  // password change. Existing accounts keep their old tokens until changed.
  db.exec(`CREATE TABLE IF NOT EXISTS localSessions(userId TEXT PRIMARY KEY COLLATE NOCASE, revision TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS localPasswordChange AFTER UPDATE OF password ON users
    WHEN OLD.password COLLATE BINARY IS NOT NEW.password
    BEGIN
      INSERT INTO localSessions VALUES (NEW.id, hex(randomblob(16)))
        ON CONFLICT(userId) DO UPDATE SET revision=excluded.revision;
      DELETE FROM oAuthTokens WHERE userChurchId IN (SELECT id FROM userChurches WHERE userId=NEW.id);
      DELETE FROM oAuthCodes WHERE userChurchId IN (SELECT id FROM userChurches WHERE userId=NEW.id);
      DELETE FROM oAuthDeviceCodes WHERE approvedByUserId=NEW.id;
    END;`);
  if (fresh) {
    db.exec("BEGIN; INSERT INTO roles(id, churchId, name) VALUES ('r1', '0', 'Server Admins')");
    const add = db.prepare("INSERT INTO rolePermissions(id,churchId,roleId,apiName,contentType,action) VALUES(?, '0', 'r1', 'MembershipApi', ?, ?)");
    add.run("rp1", "Server", "Admin");
    let id = 2;
    for (const type of ["Roles", "RoleMembers", "RolePermissions", "Users"]) {
      for (const action of ["Edit", "View"]) add.run("rp" + id++, type, action);
    }
    db.exec("COMMIT");
  }
  assert(!db.prepare("SELECT 1 FROM bibleVerseTexts LIMIT 1").get(), "Self-hosts must use hosted Bible lookups");
} finally {
  db.close();
}
if (fresh) renameSync(initial, file);
export { file, churches, layout, execute };
export function attach(installLocalDirectory, registerLocalWorker) {
  const shared = directory(file);
  const sessions = new DatabaseSync(file, { readOnly: true });
  sessions.exec("PRAGMA busy_timeout=5000");
  const revision = sessions.prepare("SELECT revision FROM localSessions WHERE userId=?");
  installLocalDirectory(input => shared.execute(input), (id, key) => claim(file, id, key), id => revision.get(id)?.revision);
  registerLocalWorker(async input => {
    try {
      return await execute(input);
    } catch (error) {
      return { ok: false, church: input.church, code: [1555, 2067].includes(error.errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR" };
    }
  }, { sqliteDirectory: true, layout });
}
