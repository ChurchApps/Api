// Run without any AWS environment. Never accept a database endpoint from the metadata.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "mysql2/promise";
import { checkMysqlLayout, databaseConfig } from "../../../tools/church-store/transfer.mjs";
import { getLayout } from "../../../tools/church-store/layout.ts";
import lifecycle from "../lifecycle.cjs";
const { endpoint, schemas } = databaseConfig("sqvalprodprep");
assert(!process.env.AWS_ACCESS_KEY_ID && !process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.ENVIRONMENT === "dev");
assert(
  endpoint.host === "127.0.0.1" &&
    endpoint.port === 13306 &&
    endpoint.user === "root" &&
    endpoint.password === "scratch",
);
const root = process.argv[2];
const live = JSON.parse(readFileSync(join(root, "live-layout.json")));
const canonical = JSON.parse(readFileSync(join(root, "synthetic-layout.json")));
const accepted = lifecycle.validateLayout(live);
assert(accepted.length === 134 && canonical.length === accepted.length);
function ident(name) {
  assert(/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name));
  return "`" + name + "`";
}
function signature(indexes) {
  return JSON.stringify(indexes.map((i) => JSON.stringify([i.unique, i.columns])).sort());
}
const db = await createConnection(endpoint);
try {
  for (const t of canonical) {
    const match = live.find((x) => x.module === t.module && x.name === t.name);
    assert(match && match.columns.length === t.columns.length);
    const name = ident(schemas.get(t.module)) + "." + ident(t.name);
    for (const c of t.columns) {
      const actual = match.columns.find((x) => x.name === c.name);
      assert(actual && actual.pk === c.pk && actual.def === c.def);
      if (c.kind === actual.kind && c.required === actual.required) continue;
      const id = t.module + "." + t.name + "." + c.name;
      let type;
      if (["giving.eventLogs.id", "messaging.notifications.triggeredByPersonId"].includes(id)) {
        const size = Number(actual.width);
        assert(actual.kind === "varchar" && Number.isSafeInteger(size) && size >= 11 && size <= 512);
        type = "VARCHAR(" + size + ") " + (actual.required ? "NOT NULL" : "NULL");
      } else if (id === "giving.subscriptionFunds.churchId") type = "VARCHAR(11) NOT NULL";
      else if (id === "content.events.registrationEnabled") type = "BIT(1) NULL DEFAULT b'0'";
      else throw Error("Unexpected column change");
      await db.query("ALTER TABLE " + name + " MODIFY " + ident(c.name) + " " + type);
    }
    if (signature(t.indexes) === signature(match.indexes)) continue;
    const [old] = await db.execute(
      "SELECT DISTINCT index_name AS idx FROM information_schema.statistics WHERE table_schema=? AND table_name=? AND index_name!='PRIMARY'",
      [schemas.get(t.module), t.name],
    );
    const clauses = old.map((i) => "DROP INDEX " + ident(i.idx));
    for (const [n, index] of match.indexes.entries()) {
      assert(index.columns.every((c) => t.columns.some((x) => x.name === c)));
      clauses.push(
        "ADD " +
          (index.unique ? "UNIQUE " : "") +
          "INDEX rehearsal_" +
          n +
          " (" +
          index.columns.map(ident).join(",") +
          ")",
      );
    }
    await db.query("ALTER TABLE " + name + " " + clauses.join(","));
  }
  await checkMysqlLayout(db, schemas, live, true);
  const result = await getLayout();
  await checkMysqlLayout(db, schemas, result, true);
  writeFileSync(join(root, "mirror.json"), JSON.stringify(result), { flag: "wx", mode: 0o600 });
  console.log("Verified disposable MySQL matches all 134 selected live tenant definitions and index signatures");
} finally {
  await db.end();
}
