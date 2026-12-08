import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RecurrenceHelper } from "../RecurrenceHelper.js";

const d = (iso: string) => new Date(iso);

describe("RecurrenceHelper.getOccurrences", () => {
  it("returns the single occurrence for a non-recurring event inside the window", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-07-01T10:00:00"), end: d("2026-07-01T11:00:00") },
      d("2026-06-01T00:00:00"),
      d("2026-08-01T00:00:00")
    );
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].start, d("2026-07-01T10:00:00"));
    assert.deepEqual(result[0].end, d("2026-07-01T11:00:00"));
  });

  it("returns nothing for a non-recurring event outside the window", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-05-01T10:00:00"), end: d("2026-05-01T11:00:00") },
      d("2026-06-01T00:00:00"),
      d("2026-08-01T00:00:00")
    );
    assert.equal(result.length, 0);
  });

  it("expands a weekly rule and preserves the event's time-of-day and duration", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-07-01T18:30:00"), end: d("2026-07-01T20:00:00"), recurrenceRule: "FREQ=WEEKLY;BYDAY=WE" },
      d("2026-07-01T00:00:00"),
      d("2026-07-31T23:59:59")
    );
    assert.equal(result.length, 5);
    for (const occ of result) {
      assert.equal(occ.start.getDay(), 3);
      assert.equal(occ.start.getHours(), 18);
      assert.equal(occ.start.getMinutes(), 30);
      assert.equal(occ.end.getTime() - occ.start.getTime(), 90 * 60 * 1000);
    }
  });

  it("honors COUNT in the rule", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-07-01T09:00:00"), end: d("2026-07-01T10:00:00"), recurrenceRule: "FREQ=DAILY;COUNT=3" },
      d("2026-06-01T00:00:00"),
      d("2026-12-31T00:00:00")
    );
    assert.equal(result.length, 3);
  });

  it("caps the number of expanded occurrences", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-01-01T09:00:00"), end: d("2026-01-01T10:00:00"), recurrenceRule: "FREQ=DAILY" },
      d("2026-01-01T00:00:00"),
      d("2030-01-01T00:00:00"),
      10
    );
    assert.equal(result.length, 10);
  });

  it("falls back to a single occurrence on an unparseable rule", () => {
    const result = RecurrenceHelper.getOccurrences(
      { start: d("2026-07-01T10:00:00"), end: d("2026-07-01T11:00:00"), recurrenceRule: "NOT A RULE" },
      d("2026-06-01T00:00:00"),
      d("2026-08-01T00:00:00")
    );
    assert.equal(result.length, 1);
  });
  it("omits occurrences whose calendar date is in exceptionDates", () => {
    const start = d("2026-07-01T18:30:00");
    const result = RecurrenceHelper.getOccurrences(
      {
        start,
        end: d("2026-07-01T20:00:00"),
        recurrenceRule: "FREQ=WEEKLY;BYDAY=WE",
        exceptionDates: [d("2026-07-08T12:00:00")]
      },
      d("2026-07-01T00:00:00"),
      d("2026-07-31T23:59:59")
    );
    const days = result.map((o) => o.start.getDate());
    assert.ok(days.includes(1));
    assert.ok(!days.includes(8));
    assert.equal(result.length, 4);
  });
});

describe("RecurrenceHelper.overlaps", () => {
  it("detects overlapping and non-overlapping intervals (end exclusive)", () => {
    assert.equal(RecurrenceHelper.overlaps(d("2026-07-01T10:00:00"), d("2026-07-01T11:00:00"), d("2026-07-01T10:30:00"), d("2026-07-01T11:30:00")), true);
    assert.equal(RecurrenceHelper.overlaps(d("2026-07-01T10:00:00"), d("2026-07-01T11:00:00"), d("2026-07-01T11:00:00"), d("2026-07-01T12:00:00")), false);
    assert.equal(RecurrenceHelper.overlaps(d("2026-07-01T10:00:00"), d("2026-07-01T11:00:00"), d("2026-07-02T10:00:00"), d("2026-07-02T11:00:00")), false);
  });
});
