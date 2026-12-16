// Runs as the directory service user. Only the private copy receives candidate SQL.
import assert from "node:assert/strict";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { directory } from "../demo-directory/service.mjs";
import { latest } from "../../tools/shared-trial/schema.mjs";
import { registerLanguage } from "../../tools/shared-trial/language.mjs";

function size(path) {
  const state = lstatSync(path);
  assert(state.isFile() && state.size > 0 && state.nlink === 1, "database-placement");
  return state.size;
}

export async function prepare(root, work, stage, operation) {
  assert(["demo", "prod"].includes(stage));
  assert(["rehearse", "capture", "verify"].includes(operation));
  const production = stage === "prod";
  const shared = join(root, "shared.sqlite");
  const verses = join(root, "verses.sqlite");
  const target = join(work, operation + ".sqlite");
  const bytes = size(shared);
  // Production verses stay on the attached volume. Never copy or attach them here.
  const verseBytes = production ? size(verses) : 0;
  if (!production) assert(!existsSync(verses), "database-placement");
  const db = new DatabaseSync(shared, { readOnly: true });
  let version;
  try {
    registerLanguage(db);
    db.exec("PRAGMA busy_timeout=5000");
    version = db.prepare("PRAGMA user_version").get().user_version;
    assert(Number.isSafeInteger(version) && version >= 1 && version <= latest, "schema-history");
    assert.equal(!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='bibleVerseTexts' COLLATE NOCASE").get(), !production, "database-placement");
    if (operation === "verify") {
      assert.equal(version, latest, "schema-history");
      return version;
    }
    const { bavail, bsize } = statfsSync(root);
    // Reserve room for the migration, a recovery copy and the worker's largest checkpoint.
    assert(bavail * bsize > 4 * bytes + Math.max(bytes, verseBytes) + 256 * 1024 ** 2, "disk-space");
    assert(!existsSync(target));
    try {
      await backup(db, target, { rate: 1024 });
    } catch {
      throw Error("snapshot");
    }
  } finally {
    db.close();
  }
  if (operation === "capture") {
    const fd = openSync(target, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    return version;
  }
  const service = directory(target);
  try {
    const reply = await service.execute({ op: "health" });
    assert(reply.ok && reply.version === latest);
  } finally {
    await service.close();
  }
  const check = new DatabaseSync(target, { readOnly: true });
  try {
    registerLanguage(check);
    assert.equal(!!check.prepare("SELECT 1 FROM sqlite_schema WHERE name='bibleVerseTexts' COLLATE NOCASE").get(), !production, "database-placement");
    assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    check.close();
  }
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [stage, operation, work] = process.argv.slice(2);
  try {
    assert.match(work, /^\/var\/lib\/directory\/\.upgrade-[a-zA-Z0-9]{10}$/);
    const from = await prepare("/var/lib/directory", work, stage, operation);
    console.log("Directory", operation, "verified", from, "target", latest);
  } catch (error) {
    // Emit only fixed categories. SQLite errors and assertion messages may include private values.
    const message = error.message || "";
    const cause = ["schema-history", "database-placement", "snapshot", "disk-space"].find(code => message.startsWith(code));
    if (cause) console.log(cause);
    else if (/migration|tenant schema|version/i.test(message)) console.log("schema-history");
    else if (/unique|constraint|already exists/i.test(message)) console.log("schema-conflict");
    else if (/integrity|malformed|corrupt/i.test(message)) console.log("database-integrity");
    else console.log("runtime");
    process.exitCode = 1;
  }
}
