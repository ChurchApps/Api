/** Tests that times copied to a new or repeated plan land on the new plan's calendar date. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PlanCopyDateHelper } from "../PlanCopyDateHelper.js";

describe("PlanCopyDateHelper.shiftTime", () => {
  // The source plan's date comes back from the DATE column as midnight UTC; the new plan's date is
  // whatever the browser sent (local noon), so the two sides differ by a fraction of a day.
  const cases = [
    { name: "local noon west of Greenwich (Central)", oldDate: "2026-12-12T00:00:00Z", newDate: "2026-12-19T18:00:00Z", time: "2026-12-12T15:00:00Z", expected: "2026-12-19T15:00:00.000Z" },
    { name: "local noon far west of Greenwich (Hawaii)", oldDate: "2026-12-12T00:00:00Z", newDate: "2026-12-19T22:00:00Z", time: "2026-12-12T19:00:00Z", expected: "2026-12-19T19:00:00.000Z" },
    { name: "local noon east of Greenwich", oldDate: "2026-12-12T00:00:00Z", newDate: "2026-12-19T10:00:00Z", time: "2026-12-12T08:00:00Z", expected: "2026-12-19T08:00:00.000Z" },
    { name: "both dates midnight UTC", oldDate: "2026-12-12T00:00:00Z", newDate: "2026-12-19T00:00:00Z", time: "2026-12-12T15:00:00Z", expected: "2026-12-19T15:00:00.000Z" },
    { name: "across a month boundary", oldDate: "2026-03-30T00:00:00Z", newDate: "2026-04-06T17:00:00Z", time: "2026-03-30T14:00:00Z", expected: "2026-04-06T14:00:00.000Z" }
  ];
  for (const c of cases) {
    it(`moves the time by whole calendar days: ${c.name}`, () => {
      const result = PlanCopyDateHelper.shiftTime(new Date(c.time), new Date(c.newDate), new Date(c.oldDate));
      assert.equal(result.toISOString(), c.expected);
    });
  }

  it("does not drift when each repeated plan is copied from the one before (Central)", () => {
    let oldDate = "2026-12-12";
    let time = new Date("2026-12-12T15:00:00Z");
    for (const next of ["2026-12-19", "2026-12-26", "2027-01-02"]) {
      time = PlanCopyDateHelper.shiftTime(time, new Date(next + "T18:00:00Z"), new Date(oldDate + "T00:00:00Z"));
      assert.equal(time.toISOString(), next + "T15:00:00.000Z");
      oldDate = next;
    }
  });
});
