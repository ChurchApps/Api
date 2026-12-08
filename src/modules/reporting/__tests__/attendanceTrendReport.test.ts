import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import fs from "fs";
import path from "path";

describe("attendanceTrend report", () => {
  const reportPath = path.join(process.cwd(), "reports", "attendanceTrend.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const main = report.queries.find((q: { keyName: string }) => q.keyName === "main");
  const sql = (main?.sqlLines || []).join("\n");
  const param = (keyName: string) => report.parameters.find((p: { keyName: string }) => p.keyName === keyName);
  const output = (outputType: string) => report.outputs.find((o: { outputType: string }) => o.outputType === outputType);

  it("has Start Date and End Date filters", () => {
    assertObjectContains(param("startDate"), { displayName: "Start Date", source: "date", defaultValue: "lastYear" });
    assertObjectContains(param("endDate"), { displayName: "End Date", source: "date", defaultValue: "today" });
  });

  it("limits visits to the selected date range", () => {
    assert.match(sql, /v\.visitDate >= :startDate/);
    assert.match(sql, /v\.visitDate < DATE_ADD\(:endDate, INTERVAL 1 DAY\)/);
  });

  it("lists the distinct session dates in each week", () => {
    assert.match(sql, /GROUP_CONCAT\(DISTINCT DATE_FORMAT\(v\.visitDate.*\) AS sessionDates/);
    assert.deepEqual(output("table").columns.map((c: { value: string }) => c.value), ["week", "visits", "sessionDates"]);
  });

  it("keeps the bar chart as Week / Visits", () => {
    assert.deepEqual(output("barChart").columns.map((c: { value: string }) => c.value), ["week", "visits"]);
  });
});
