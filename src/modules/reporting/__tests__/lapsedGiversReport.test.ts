import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "fs";
import path from "path";

describe("lapsedGivers report", () => {
  const reportPath = path.join(process.cwd(), "reports", "lapsedGivers.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const sql = (report.queries?.[0]?.sqlLines || []).join("\n");

  it("exists with keyName lapsedGivers", () => {
    assert.equal(fs.existsSync(reportPath), true);
    assert.equal(report.keyName, "lapsedGivers");
  });

  it("runs against the giving db", () => {
    assert.equal(report.queries?.[0]?.db, "giving");
  });

  it("selects gifts in the previous window that have no gift in the current window", () => {
    assert.match(sql, /d\.donationDate >= :prevStart AND d\.donationDate < DATE_ADD\(:prevEnd, INTERVAL 1 DAY\)/);
    assert.match(sql, /d2\.donationDate >= :currStart AND d2\.donationDate < DATE_ADD\(:currEnd, INTERVAL 1 DAY\)/);
    assert.match(sql, /not in/i);
  });

  it("excludes anonymous donations", () => {
    assert.match(sql, /personId is not null/i);
  });

  it("requires the donations View permission", () => {
    const actions = (report.permissions || []).flatMap((p: { requireOne: { action: string }[] }) => p.requireOne.map((r) => r.action));
    assert.ok(actions.includes("View"));
  });

  it("outputs person, last gift date and previous total", () => {
    const columns = report.outputs?.[0]?.columns || [];
    const values = columns.map((c: { value: string }) => c.value);
    assert.deepEqual(values, ["personId", "lastGiftDate", "previousTotal"]);
    assert.equal(columns.find((c: { value: string }) => c.value === "personId").formatter, "person");
  });
});
