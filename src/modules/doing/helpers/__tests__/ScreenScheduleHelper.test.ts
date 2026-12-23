/** Tests FreePlay screen schedule expansion (church wall clock → instants) and the overlap rule. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScheduleEntry } from "../../models/index.js";
import { ScreenScheduleHelper } from "../ScreenScheduleHelper.js";

const TZ = "America/Chicago";

const dailyLoop: ScheduleEntry = { id: "A", screenGroupId: "G", targetType: "playlist", targetId: "P1", start: "2026-10-01T08:00:00", end: "2026-10-01T12:00:00", recurrenceRule: "FREQ=DAILY", endBehavior: "loop", enabled: true };
const announcement: ScheduleEntry = { id: "B", screenGroupId: "G", targetType: "playlist", targetId: "P2", start: "2026-10-19T10:00:00", end: "2026-10-19T11:00:00", endBehavior: "fallback", enabled: true };
const disabled: ScheduleEntry = { id: "C", screenGroupId: "G", targetType: "playlist", targetId: "P3", start: "2026-10-19T09:00:00", end: "2026-10-19T20:00:00", enabled: false };

describe("ScreenScheduleHelper.playbackEndBehavior", () => {
  it("sends teacher paced for a schedule saved as hold last", () => {
    assert.equal(ScreenScheduleHelper.playbackEndBehavior("holdLast"), "teacherPaced");
    assert.equal(ScreenScheduleHelper.playbackEndBehavior("teacherPaced"), "teacherPaced");
    assert.equal(ScreenScheduleHelper.playbackEndBehavior("loop"), "loop");
    assert.equal(ScreenScheduleHelper.playbackEndBehavior("fallback"), "fallback");
    assert.equal(ScreenScheduleHelper.playbackEndBehavior(undefined), "loop");
    assert.equal(ScreenScheduleHelper.playbackEndBehavior(""), "loop");
  });
});

describe("ScreenScheduleHelper.expand", () => {
  const now = new Date("2026-10-19T14:00:00Z");

  it("expands in the church time zone, keeps the in-progress occurrence and skips disabled entries", () => {
    const occ = ScreenScheduleHelper.expand([dailyLoop, announcement, disabled], now, TZ);
    assert.equal(occ.some((o) => o.entry.id === "C"), false);
    const loop = occ.filter((o) => o.entry.id === "A");
    assert.equal(loop[0].start.toISOString(), "2026-10-19T13:00:00.000Z");
    assert.equal(loop[0].end.toISOString(), "2026-10-19T17:00:00.000Z");
    assert.equal(loop.every((o) => o.start < new Date(now.getTime() + 7 * 24 * 3600 * 1000)), true);
    assert.deepEqual(occ.filter((o) => o.entry.id === "B").map((o) => o.start.toISOString()), ["2026-10-19T15:00:00.000Z"]);
  });

  it("holds the wall-clock time across a DST change", () => {
    const occ = ScreenScheduleHelper.expand([dailyLoop], new Date("2026-10-29T12:00:00Z"), TZ);
    const starts = occ.map((o) => o.start.toISOString());
    assert.ok(starts.includes("2026-10-31T13:00:00.000Z"));
    assert.ok(starts.includes("2026-11-02T14:00:00.000Z"));
  });
});

describe("ScreenScheduleHelper.buildTimeline", () => {
  const now = new Date("2026-10-19T14:00:00Z");
  const occ = ScreenScheduleHelper.expand([dailyLoop, announcement], now, TZ).filter((o) => o.start < new Date("2026-10-20T00:00:00Z"));
  const timeline = ScreenScheduleHelper.buildTimeline(occ);

  it("lets the latest start win and resumes the earlier entry afterwards", () => {
    assert.deepEqual(timeline.map((s) => [s.entry.id, s.start.toISOString(), s.end.toISOString()]), [
      ["A", "2026-10-19T13:00:00.000Z", "2026-10-19T15:00:00.000Z"],
      ["B", "2026-10-19T15:00:00.000Z", "2026-10-19T16:00:00.000Z"],
      ["A", "2026-10-19T16:00:00.000Z", "2026-10-19T17:00:00.000Z"]
    ]);
    assert.equal(new Set(timeline.map((s) => s.id)).size, timeline.length);
  });

  it("plays scheduled entries over the fallback and leaves gaps to the fallback", () => {
    assert.equal(ScreenScheduleHelper.segmentAt(timeline, new Date("2026-10-19T15:30:00Z"))?.entry.id, "B");
    assert.equal(ScreenScheduleHelper.segmentAt(timeline, new Date("2026-10-19T14:30:00Z"))?.entry.id, "A");
    assert.equal(ScreenScheduleHelper.segmentAt(timeline, new Date("2026-10-19T18:00:00Z")), null);
  });
});

describe("ScreenScheduleHelper item helpers", () => {
  it("keys the cache on provider, file and url without the query string", () => {
    assert.equal(ScreenScheduleHelper.cacheKey("dropbox", "f1", "https://x/a.mp4?sig=1"), ScreenScheduleHelper.cacheKey("dropbox", "f1", "https://x/a.mp4?sig=2"));
    assert.notEqual(ScreenScheduleHelper.cacheKey("dropbox", "f1", "https://x/a.mp4"), ScreenScheduleHelper.cacheKey("dropbox", "f2", "https://x/a.mp4"));
  });

  it("maps providers to resolve modes", () => {
    assert.equal(ScreenScheduleHelper.resolveType("freeshow"), "lan");
    assert.equal(ScreenScheduleHelper.resolveType("googledrive"), "url");
    assert.equal(ScreenScheduleHelper.resolveType("onedrive"), "url");
    assert.equal(ScreenScheduleHelper.resolveType("lessonschurch"), "url");
  });
});

describe("ScreenScheduleHelper teacher paced entries", () => {
  it("carries the teacher paced end behaviour onto its occurrences", () => {
    const lesson: ScheduleEntry = { id: "L", screenGroupId: "G", targetType: "planType", targetId: "PL1", start: "2026-10-19T09:00:00", end: "2026-10-19T10:00:00", endBehavior: "teacherPaced", enabled: true };
    const timeline = ScreenScheduleHelper.buildTimeline(ScreenScheduleHelper.expand([lesson], new Date("2026-10-19T13:30:00Z"), TZ));
    assert.deepEqual(timeline.map((s) => [s.entry.endBehavior, s.start.toISOString(), s.end.toISOString()]), [["teacherPaced", "2026-10-19T14:00:00.000Z", "2026-10-19T15:00:00.000Z"]]);
  });
});

describe("ScreenScheduleHelper.mediaTypeFromUrl extensionless video hosts (#1412)", () => {
  it("treats lessons.church externalVideos and Mux URLs as video", () => {
    assert.equal(ScreenScheduleHelper.mediaTypeFromUrl("https://api.lessons.church/externalVideos/download/9DgTnt_fXPu"), "video");
    assert.equal(ScreenScheduleHelper.mediaTypeFromUrl("https://stream.mux.com/abc123"), "video");
    assert.equal(ScreenScheduleHelper.mediaTypeFromUrl("https://content.lessons.church/slide.jpg"), "image");
  });
});

describe("ScreenScheduleHelper.fileVersion", () => {
  it("reads the upload time only from hosts whose addresses are stable", () => {
    assert.equal(ScreenScheduleHelper.fileVersion("https://content.lessons.church/files/a.mp4?dt=1700000000000"), "1700000000000");
    assert.equal(ScreenScheduleHelper.fileVersion("https://content.churchapps.org/c1/a.png?dt=17"), "17");
    assert.equal(ScreenScheduleHelper.fileVersion("https://content.lessons.church/files/a.mp4"), undefined);
    assert.equal(ScreenScheduleHelper.fileVersion("https://dl.dropboxusercontent.com/a.mp4?dt=17"), undefined);
    assert.equal(ScreenScheduleHelper.fileVersion(undefined), undefined);
  });
});
