import { after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Kysely, MysqlDialect } from "kysely";
import { createDemoDirectoryPool } from "../shared/infrastructure/demo/DemoDirectoryPool.js";
import { directory } from "../../deploy/demo-directory/service.mjs";
import { upgrade } from "../../tools/shared-trial/schema.mjs";
import { createTables } from "../../deploy/church-store/lifecycle.cjs";

// Repository tests exercise one module at a time, including deliberately mixed
// church IDs to check predicates. Load its logical tables into a disposable
// SQLite directory. Worker tests cover physical prefixes and file isolation.
export function sqliteFixture<T = never>(module: string) {
  process.env.TZ = "UTC"; // Same date conversion as both deployed workers.
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  const file = join(root, "fixture.sqlite");
  const db = new DatabaseSync(file);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE");
  const tables = upgrade(db).filter(t => t.module === module && !exists.get(t.name));
  const schema = new DatabaseSync(":memory:");
  createTables(schema, "fixture", tables);
  for (const { sql } of schema.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type DESC").all()) {
    db.exec(String(sql).replaceAll('"' + module + "_", '"').replace(" CHECK (churchId COLLATE BINARY = 'fixture')", ""));
  }
  schema.close();
  db.close();
  const service = directory(file, { log: console.warn });
  after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pool = createDemoDirectoryPool(input => service.execute(input), module);
  return new Kysely<T>({ dialect: new MysqlDialect({ pool }) });
}
