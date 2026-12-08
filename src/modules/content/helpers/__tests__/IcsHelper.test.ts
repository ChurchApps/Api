import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IcsHelper } from "../IcsHelper.js";

const wrap = (vevents: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n${vevents}END:VCALENDAR\r\n`;

describe("IcsHelper.parseEvents", () => {
  it("parses a basic timed event", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nDTEND:20260710T200000\r\nSUMMARY:Youth Night\r\nDESCRIPTION:Pizza and games\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result.length, 1);
    assert.equal(result[0].title, "Youth Night");
    assert.equal(result[0].description, "Pizza and games");
    assert.deepEqual(result[0].start, new Date(2026, 6, 10, 18, 0, 0));
    assert.deepEqual(result[0].end, new Date(2026, 6, 10, 20, 0, 0));
    assert.ok(!result[0].allDay);
  });

  it("reads an escaped LOCATION", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nSUMMARY:Picnic\r\nLOCATION:City Park\\, shelter 3\r\nEND:VEVENT\r\n");
    assert.equal(IcsHelper.parseEvents(ics)[0].location, "City Park, shelter 3");
  });

  it("parses UTC timestamps", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000Z\r\nDTEND:20260710T200000Z\r\nSUMMARY:UTC Event\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].start.getTime(), Date.UTC(2026, 6, 10, 18, 0, 0));
  });

  it("parses all-day events and defaults the end to the next day", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20260704\r\nSUMMARY:Independence Day\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].allDay, true);
    assert.deepEqual(result[0].start, new Date(2026, 6, 4));
    assert.deepEqual(result[0].end, new Date(2026, 6, 5));
  });

  it("passes the RRULE through verbatim", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nDTEND:20260710T190000\r\nRRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=10\r\nSUMMARY:Weekly\r\nEND:VEVENT\r\n");
    assert.equal(IcsHelper.parseEvents(ics)[0].recurrenceRule, "FREQ=WEEKLY;BYDAY=FR;COUNT=10");
  });

  it("parses multiple events and skips ones without DTSTART", () => {
    const ics = wrap(
      "BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nSUMMARY:One\r\nEND:VEVENT\r\n" +
        "BEGIN:VEVENT\r\nSUMMARY:No start\r\nEND:VEVENT\r\n" +
        "BEGIN:VEVENT\r\nDTSTART:20260711T180000\r\nSUMMARY:Two\r\nEND:VEVENT\r\n"
    );
    const result = IcsHelper.parseEvents(ics);
    assert.deepEqual(result.map((e) => e.title), ["One", "Two"]);
  });

  it("unfolds continuation lines and unescapes text", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nSUMMARY:Long titl\r\n e here\r\nDESCRIPTION:Line one\\nLine two\\, with comma\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].title, "Long title here");
    assert.equal(result[0].description, "Line one\nLine two, with comma");
  });

  it("uses DURATION when DTEND is missing", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nDURATION:PT1H30M\r\nSUMMARY:Duration Event\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].end.getTime() - result[0].start.getTime(), 90 * 60 * 1000);
  });

  it("defaults a timed event without DTEND or DURATION to one hour", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nSUMMARY:No End\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].end.getTime() - result[0].start.getTime(), 60 * 60 * 1000);
  });

  it("converts TZID times to the right instant", () => {
    const ics = wrap("BEGIN:VEVENT\r\nDTSTART;TZID=America/Chicago:20260710T180000\r\nDTEND;TZID=America/Chicago:20260110T200000\r\nSUMMARY:Zoned\r\nEND:VEVENT\r\n");
    const result = IcsHelper.parseEvents(ics);
    assert.equal(result[0].start.getTime(), Date.UTC(2026, 6, 10, 23, 0, 0));
    assert.equal(result[0].end.getTime(), Date.UTC(2026, 0, 11, 2, 0, 0));
  });

  it("uses the church time zone for floating times and unknown TZIDs", () => {
    const ics = wrap(
      "BEGIN:VEVENT\r\nDTSTART:20260710T180000\r\nSUMMARY:Floating\r\nEND:VEVENT\r\n" +
        "BEGIN:VEVENT\r\nDTSTART;TZID=\"Central Standard Time\":20260710T180000\r\nSUMMARY:Windows zone\r\nEND:VEVENT\r\n"
    );
    const result = IcsHelper.parseEvents(ics, "America/New_York");
    assert.equal(result[0].start.getTime(), Date.UTC(2026, 6, 10, 22, 0, 0));
    assert.equal(result[1].start.getTime(), Date.UTC(2026, 6, 10, 22, 0, 0));
  });

  it("returns an empty array for non-ics text", () => {
    assert.equal(IcsHelper.parseEvents("hello world").length, 0);
  });
});
