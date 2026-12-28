import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IcsWriter } from "../IcsWriter.js";

const lines = (value: string) => value.split("\r\n");

describe("IcsWriter", () => {
  it("writes a timed, repeating event", () => {
    const start = Date.UTC(2026, 11, 6, 15, 30);
    const { error, value } = IcsWriter.createEvents([{ uid: "e1", start, end: start + 3600000, title: "Prayer, praise; more", description: "One\nTwo \\ three", location: "Main St", recurrenceRule: "FREQ=WEEKLY;BYDAY=SU", exclusionDates: [start] }], { calName: "Grace" });
    assert.equal(error, null);
    const written = lines(value);
    for (const line of [
      "X-WR-CALNAME:Grace",
      "UID:e1",
      "SUMMARY:Prayer\\, praise\\; more",
      "DTSTART:20261206T153000Z",
      "DTEND:20261206T163000Z",
      "DESCRIPTION:One\\nTwo \\\\ three",
      "LOCATION:Main St",
      "RRULE:FREQ=WEEKLY;BYDAY=SU",
      "EXDATE:20261206T153000Z"
    ]) assert.ok(written.includes(line), line);
    assert.equal(written[0], "BEGIN:VCALENDAR");
    assert.ok(value.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"));
  });

  it("writes all-day events as dates, with no end when it is the same day", () => {
    const { value } = IcsWriter.createEvents([{ start: [2026, 1, 5], end: [2026, 1, 6] }, { start: [2026, 1, 5], end: [2026, 1, 5] }]);
    assert.equal(value.match(/DTSTART;VALUE=DATE:20260105/g).length, 2);
    assert.equal(value.match(/DTEND/g).length, 1);
  });

  it("leaves out an empty EXDATE, which strict calendar apps reject", () => {
    assert.ok(!IcsWriter.createEvents([{ start: 0, exclusionDates: [] }]).value.includes("EXDATE"));
  });

  it("folds long lines without splitting an emoji", () => {
    const title = "🎉".repeat(200);
    const { value } = IcsWriter.createEvents([{ start: 0, title }]);
    assert.ok(lines(value).every((line) => Array.from(line).length <= 75));
    assert.ok(value.replace(/\r\n\t/g, "").includes("SUMMARY:" + title));
  });

  it("reports an invalid date as an error", () => {
    const { error, value } = IcsWriter.createEvents([{ start: NaN }]);
    assert.ok(error);
    assert.equal(value, null);
  });
});
