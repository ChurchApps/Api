import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
const { GRADES, nextGrade } = await import("../GradeMapping.js");
const { GradePromotionHelper } = await import("../GradePromotionHelper.js");

describe("nextGrade", () => {
  it("advances each grade to the next one end-to-end", () => {
    const expected = [
      "K", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "Graduated"
    ];
    const advanced = GRADES.slice(0, -1).map((g) => nextGrade(g));
    assert.deepEqual(advanced, expected);
  });

  it("chains PreK all the way to Graduated", () => {
    let g: string | null = "PreK";
    const path: string[] = [g];
    for (let i = 0; i < GRADES.length + 2; i++) {
      g = nextGrade(g);
      if (g === null) break;
      path.push(g);
    }
    assert.equal(path[path.length - 1], "Graduated");
    assert.deepEqual(path, GRADES);
  });

  it("leaves Graduated untouched", () => {
    assert.equal(nextGrade("Graduated"), null);
  });

  it("leaves null/undefined/empty untouched", () => {
    assert.equal(nextGrade(null), null);
    assert.equal(nextGrade(undefined), null);
    assert.equal(nextGrade(""), null);
  });

  it("leaves unrecognized values untouched", () => {
    assert.equal(nextGrade("College"), null);
  });
});

describe("GradePromotionHelper.localDate", () => {
  const now = new Date("2026-08-15T03:00:00Z");

  it("uses the church's time zone for the calendar day", () => {
    assert.deepEqual(GradePromotionHelper.localDate(now, "America/Chicago"), { year: "2026", todayMMDD: "08-14" });
    assert.deepEqual(GradePromotionHelper.localDate(now, "UTC"), { year: "2026", todayMMDD: "08-15" });
  });

  it("falls back to UTC for a missing or invalid zone", () => {
    assert.deepEqual(GradePromotionHelper.localDate(now, undefined), { year: "2026", todayMMDD: "08-15" });
    assert.deepEqual(GradePromotionHelper.localDate(now, "Not/AZone"), { year: "2026", todayMMDD: "08-15" });
  });
});
