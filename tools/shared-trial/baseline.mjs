// Developer tool. Export only schema declarations from a localhost snapshot.
import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { copy } from "./copy.mjs";
assert(!process.env.GITHUB_ACTIONS && !process.env.AWS_LAMBDA_FUNCTION_NAME);
const db = new DatabaseSync(":memory:"),
  layout = [];
try {
  await copy(db, false, () => {}, layout);
  const ddl = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type IN ('table','index') AND sql IS NOT NULL ORDER BY rowid")
    .all()
    .map((r) => r.sql);
  assert(ddl.every((sql) => /^CREATE (TABLE |(UNIQUE )?INDEX )/.test(sql)));
  for (const [name, list] of [
    ["directory", ddl],
    ["tenants", layout],
  ]) {
    const data = "[\n" + list.map((entry) => "  " + JSON.stringify(entry)).join(",\n") + "\n]\n";
    writeFileSync(new URL("./" + name + "-v1.json", import.meta.url), data, { flag: "wx" });
  }
} finally {
  db.close();
}
