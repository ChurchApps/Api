import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "fs";
import path from "path";

describe("group attendance report", () => {
  const reportPath = path.join(process.cwd(), "reports", "groupAttendance.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const querySql = (keyName: string) => (report.queries.find((q: { keyName: string }) => q.keyName === keyName)?.sqlLines || []).join("\n");
  const columns = report.outputs[0].columns;

  it("selects the visit check-in time", () => {
    assert.match(querySql("main"), /v\.checkinTime/);
  });

  it("selects each person's membership status", () => {
    assert.match(querySql("people"), /membershipStatus/);
  });

  it("outputs Checked In and Membership Status columns after Person", () => {
    assert.deepEqual(columns.map((c: { header: string }) => c.header), ["Session Date", "Service Time", "Group", "Person", "Checked In", "Membership Status"]);
    assert.equal(columns.find((c: { value: string }) => c.value === "checkinTime")?.formatter, "time");
    assert.equal(columns.find((c: { value: string }) => c.value === "people.membershipStatus")?.formatter, "string");
  });

  it("keeps the session, service time and group groupings", () => {
    assert.deepEqual(report.outputs[0].groupings, [1, 1, 1]);
  });
});
