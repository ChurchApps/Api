// Offline only, after reset-demo in fresh, suffixed localhost schemas. Remove the
// demo church's MySQL tenant rows so fallback cannot make browser tests pass.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConnection } from "mysql2/promise";
import { modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { getLayout } from "./layout.js";
import { ensurePublicRegistry, indexResources, indexOwnedRoutes } from "../../deploy/church-store/registry.mjs";

assert.equal(process.env.ENVIRONMENT, "dev");
assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
const church = "CHU00000001";
const suffix = process.argv[2];
assert.match(suffix, /^sqval[a-z0-9]+$/);
for (const module of modules) {
  const url = new URL(process.env[module.toUpperCase() + "_CONNECTION_STRING"]!);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(url.pathname, "/" + module + "_" + suffix);
}
assert(process.env.STORE_DIR);
const root = resolve(process.env.STORE_DIR);
mkdirSync(root, { recursive: true, mode: 0o700 });
const sqlite = join(root, church + ".sqlite");
assert(!existsSync(sqlite));
const path = join(root, "layout.json");
const layout = (await getLayout()) as { module: string; name: string }[];
writeFileSync(path, JSON.stringify(layout), { flag: "wx", mode: 0o600 });
execFileSync(
  process.execPath,
  ["tools/church-store/transfer.mjs", "to-sqlite", "--church", church, "--sqlite", sqlite, "--layout", path],
  { stdio: "inherit" },
);
const db = await createConnection(process.env.MEMBERSHIP_CONNECTION_STRING!);
const snapshot = new DatabaseSync(sqlite, { readOnly: true });
try {
  await db.query(
    "CREATE TABLE IF NOT EXISTS demoChurchStorage (churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
  );
  await ensurePublicRegistry(db);
  await db.beginTransaction();
  await db.execute("INSERT INTO demoChurchStorage(churchId,engine) VALUES (?, 'sqlite2')", [church]);
  await indexResources(
    db,
    church,
    snapshot
      .prepare("SELECT id FROM forms")
      .all()
      .map((form) => form.id as string),
  );
  await indexResources(
    db,
    church,
    snapshot
      .prepare("SELECT id FROM planTypes")
      .all()
      .map((t) => t.id as string),
    "planType",
    db,
    "doing_" + suffix,
  );
  for (const [kind, table, module] of [
    ["file", "files", "content"],
    ["conversation", "conversations", "messaging"],
  ]) {
    await indexResources(
      db,
      church,
      snapshot
        .prepare("SELECT id FROM " + table)
        .all()
        .map((row) => row.id as string),
      kind,
      db,
      module + "_" + suffix,
    );
  }
  await indexOwnedRoutes(db, church, snapshot);
  await db.execute("UPDATE demoStorageSettings SET newChurchEngine='sqlite2' WHERE id=1");
  let count = 0;
  for (const { module, name } of layout) {
    assert(modules.includes(module) && /^[a-zA-Z_]\w*$/.test(name));
    const table = /^(settings|campuses|playlists)$/i.test(name) ? module + "_" + name : name;
    const expected = snapshot.prepare('select count(*) as n from "' + table + '"').get()!.n;
    const [result] = await db.execute<import("mysql2").ResultSetHeader>(
      "delete from " + module + "_" + suffix + ".`" + name + "` where binary churchId=?",
      [church],
    );
    assert.equal(result.affectedRows, expected, module + "." + name);
    count += result.affectedRows;
  }
  assert(count > 0);
  await db.commit();
  console.log("SQLite fixture ready, removed " + count + " original tenant rows from scratch MySQL");
} catch (err) {
  await db.rollback();
  throw err;
} finally {
  snapshot.close();
  await db.end();
}
