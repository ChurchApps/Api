import { test } from "node:test";
import assert from "node:assert/strict";
import { engagementDates, summarizeEngagement } from "../../src/modules/attendance/helpers/Engagement.ts";

test("engagement uses adjacent inclusive ranges and checks actual calendar dates", () => {
  assert.deepEqual(engagementDates("2024-02-29", "2024-03-01"), {
    previous: "2024-02-27",
    start: "2024-02-29",
    end: "2024-03-01",
    until: "2024-03-02"
  });
  assert.equal(engagementDates("2023-02-29", "2023-03-01"), null);
  assert.equal(engagementDates("2024-03-03", "2024-03-01"), null);
  assert.equal(engagementDates("2024-01-01", "2025-01-01"), null);
  assert.equal(engagementDates(null, "2024-01-01"), null);
});

test("historical relatives prevent false new household counts, weeks count distinct people and volunteer access is separate", () => {
  const dates = engagementDates("2024-03-01", "2024-03-09");
  const directory = { people: ["a", "b", "c", "d", "e"].map((id) => ({ id, householdId: id <= "b" ? "ab" : id })), groups: [] };
  const visits = [
    { personId: "a", firstDay: "2020-02-10", day: null },
    { personId: "b", firstDay: "2024-03-01", day: "2024-03-01" },
    { personId: "c", firstDay: "2024-03-01", day: "2024-03-01" },
    { personId: "c", firstDay: "2024-03-01", day: "2024-03-02" },
    { personId: "d", firstDay: "2024-02-29", day: "2024-02-29" },
    { personId: "removed", firstDay: "2024-03-02", day: "2024-03-02" }
  ];
  const activity = { visits, rooms: [{ groupId: "hidden", peak: 5 }] };
  const report = summarizeEngagement(dates, directory, activity, null);
  assert.deepEqual(
    report.weeks.map((row) => row.count),
    [2, 0]
  );
  assert.deepEqual(report.households, { first: 1, returned: 1 });
  assert.deepEqual(
    report.people.map((row) => [row.id, row.days, row.prior, row.volunteer]),
    [
      ["b", 1, 0, null],
      ["c", 2, 0, null],
      ["d", 0, 1, null]
    ]
  );
  assert.deepEqual(report.groups, []);
  directory.groups.push({ id: "music", name: "Music" });
  const allowed = summarizeEngagement(dates, directory, activity, [
    { personId: "e", ministryId: "music", currentPeriod: 1 },
    { personId: "e", ministryId: "music", currentPeriod: 1 },
    { personId: "b", ministryId: "music", currentPeriod: 0 },
    { personId: "a", ministryId: "hidden", currentPeriod: 1 },
    { personId: "removed", ministryId: "music", currentPeriod: 1 }
  ]);
  assert.deepEqual(allowed.ministries, [{ id: "music", name: "Music", current: 1, previous: 1 }]);
  assert.deepEqual(
    allowed.people.filter((p) => p.volunteer).map((p) => p.id),
    ["e"]
  );
});
