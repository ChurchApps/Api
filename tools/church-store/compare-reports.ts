// Run after restoring the local browser fixture to scratch MySQL. Compare rows
// without relying on an unspecified order within ties or printing personal data.
import "reflect-metadata";
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { Kysely } from "kysely";
import { createPool } from "mysql2";
import { demoStore, modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { createKysely } from "../../src/shared/infrastructure/KyselyConnection.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { RunReportHelper } from "../../src/modules/reporting/helpers/RunReportHelper.js";
import type { Report } from "../../src/modules/reporting/models/Report.js";

const church = "CHU00000001";
const store = demoStore();
assert(store && process.env.ENVIRONMENT === "dev" && !process.env.AWS_LAMBDA_FUNCTION_NAME, "Preload the local worker");
const opts: Record<string, string> = {
  churchId: church,
  month: "1",
  startDate: "2025-01-01",
  endDate: "2026-12-31",
  year: "2026",
  prevStart: "2025-01-01",
  prevEnd: "2025-12-31",
  currStart: "2026-01-01",
  currEnd: "2026-12-31",
};
const mysql = new Map(modules.map((m) => [m, createKysely(m)]));
const mixed = new Map(
  modules.map((m) => {
    const url = process.env[m.toUpperCase() + "_CONNECTION_STRING"]!;
    assert(
      ["localhost", "127.0.0.1"].includes(new URL(url).hostname) &&
        new URL(url).pathname.startsWith("/" + m + "_sqval"),
    );
    return [m, new Kysely<unknown>({ dialect: new DemoDialect({ pool: createPool(url) }, store, m) })] as const;
  }),
);
try {
  const files = readdirSync("reports").filter((f) => f.endsWith(".json"));
  let rows = 0;
  for (const file of files) {
    const run = async () => {
      const report: Report = JSON.parse(readFileSync("reports/" + file, "utf8"));
      for (const p of report.parameters || []) p.value = opts[p.keyName!] ?? "";
      await RunReportHelper.runAllQueries(report);
      return report.queries!.map((q) => q.value!.map((r) => JSON.stringify(r)).sort());
    };
    const expected = await KyselyPool.withDatabases(mysql, run);
    const actual = await KyselyPool.withDatabases(mixed, () =>
      store.run(church, () => {
        assert(store.current()?.sqlite, "Fixture must still be registered for SQLite");
        return run();
      }),
    );
    assert(JSON.stringify(expected) === JSON.stringify(actual), "Report differs: " + file);
    for (const query of actual) rows += query.length;
  }
  assert(rows > 0, "Expected populated reports");
  console.log("Matched", rows, "query rows across", files.length, "report templates");
} finally {
  await Promise.all([...mysql.values(), ...mixed.values()].map((db) => db.destroy()));
}
