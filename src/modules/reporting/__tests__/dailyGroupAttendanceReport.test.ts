import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "fs";
import path from "path";

describe("daily group attendance report", () => {
  const reportPath = path.join(process.cwd(), "reports", "dailyGroupAttendance.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));

  it("is addressable by its key and renders as a table", () => {
    assert.equal(report.keyName, "dailyGroupAttendance");
    assert.equal(report.outputs?.[0]?.outputType, "table");
  });

  it("has a title with no unfilled placeholder", () => {
    assert.equal(report.displayName, "Group attendance by day");
  });

  it("formats the attendee count as a number", () => {
    assert.equal(report.outputs[0].columns.find((c: { value: string }) => c.value === "attendees")?.formatter, "number");
  });
});
