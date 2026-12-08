import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HolidayHelper } from "../HolidayHelper.js";

describe("HolidayHelper.getHolidays", () => {
  it("filters to the window and spans year boundaries", () => {
    const result = HolidayHelper.getHolidays(new Date(2026, 11, 20), new Date(2027, 0, 2));
    const names = result.map((h) => h.name);
    assert.deepEqual(names, ["Christmas Eve", "Christmas Day", "New Year's Eve", "New Year's Day"]);
    assert.equal(result[3].date, "2027-01-01");
  });

  it("returns nothing for a holiday-free window", () => {
    assert.deepEqual(HolidayHelper.getHolidays(new Date(2026, 7, 1), new Date(2026, 7, 31)), []);
  });
});
