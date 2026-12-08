import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "fs";
import path from "path";

describe("anniversaries report", () => {
  const reportPath = path.join(process.cwd(), "reports", "anniversaries.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const sql = (report.queries?.[0]?.sqlLines || []).join("\n");

  it("exists with keyName anniversaries", () => {
    assert.equal(fs.existsSync(reportPath), true);
    assert.equal(report.keyName, "anniversaries");
  });

  it("filters on p.anniversary rather than birthDate", () => {
    assert.match(sql, /p\.anniversary is not null/i);
    assert.match(sql, /month\(p\.anniversary\) = :month/i);
    assert.doesNotMatch(sql, /birthDate/i);
  });
});
