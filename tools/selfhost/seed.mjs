// Local synthetic data only. Never included in the Docker image or Lambda.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { indexOwnedRoutes } from "../../deploy/church-store/registry.mjs";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";
import { upgrade } from "../shared-trial/schema.mjs";

const sql = name => readFileSync(new URL("./fixtures/" + name + ".sql", import.meta.url), "utf8");

export async function seed({ file, churches, layout, execute }, { fixture = false } = {}) {
  const db = new DatabaseSync(file);
  try {
    upgrade(db);
    db.exec("BEGIN IMMEDIATE");
    for (const table of ["users", "churches", "demoChurchStorage"]) {
      assert(!db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get(), "Use an empty development database");
    }
    db.exec(sql("shared"));
    if (fixture) db.exec(sql("commons-browser"));
    const route = db.prepare("INSERT INTO demoPublicOwners(kind,resourceId,churchId) VALUES (?,?,?)");
    const registry = {
      execute(statement, args) {
        const stmt = db.prepare(statement);
        return [/^SELECT/i.test(statement) ? stmt.all(...args) : stmt.run(...args)];
      }
    };
    for (const { id } of db.prepare("SELECT id FROM churches").all()) {
      assert.match(id, /^CHU[0-9]{8}$/);
      const result = await execute({ op: "create", church: id, layout });
      assert(result.ok);
      const tenant = new DatabaseSync(join(churches, id + ".sqlite"));
      try {
        tenant.exec("BEGIN");
        tenant.exec(sql(id));
        lifecycle.verify(tenant, id);
        await indexOwnedRoutes(registry, id, tenant);
        for (const [kind, table] of [
          ["form", "membership_forms"], ["file", "content_files"],
          ["planType", "doing_planTypes"], ["conversation", "messaging_conversations"]
        ]) {
          for (const row of tenant.prepare("SELECT id FROM " + table).iterate()) route.run(kind, row.id, id);
        }
        db.prepare("INSERT INTO demoChurchStorage(churchId,engine) VALUES (?, 'sqlite2')").run(id);
        tenant.exec("COMMIT");
      } finally {
        tenant.close();
      }
    }
    assert(!db.prepare("SELECT 1 FROM bibleVerseTexts LIMIT 1").get());
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
