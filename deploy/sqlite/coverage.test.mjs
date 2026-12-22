import { test } from "node:test";
import assert from "node:assert/strict";
import { coverage } from "./coverage.mjs";

const churches = [{ id: "Sensitive01", cold: 0 }, { id: "Sensitive02", cold: 1 }];
function fixture() {
  return Object.fromEntries(["churches", "weekly", "biweekly", "archive"].map(slot => [slot, {
    Contents: ["Sensitive01","Sensitive02","IDX16ABCdef","ARC12345678","unknown0001","2ZSd14aDYE4"].map(id =>
      ({ Key: "production/" + slot + "/" + id + ".sqlite", Size: 100, ChecksumAlgorithm: ["SHA256"] }))
  }]));
}
test("matches exact directory IDs, counts unassigned backups separately and emits no identifiers", () => {
  const results = coverage(churches, fixture(), "production");
  assert.deepEqual(results, { registered: 2, archived: 1, missingCurrent: 0, missingWeekly: 0, missingBiweekly: 0, missingArchive: 0,
    missingAll: 0, extraCurrent: 4, extraMatchingDrill: 2, extraPilot: 1, extraWeekly: 4, extraBiweekly: 4 });
});
test("an empty two-week slot is counted without marking a church unprotected", () => {
  const slots = fixture();
  delete slots.biweekly.Contents;
  const result = coverage(churches, slots, "production");
  assert.equal(result.missingBiweekly, 2);
  assert.equal(result.missingAll + result.missingWeekly + result.missingArchive, 0);
});
test("equal slot counts cannot hide missing IDs, invalid checksums or stale archive keys", () => {
  const slots = fixture();
  slots.churches.Contents[0].Key = "production/churches/sensitive01.sqlite";
  slots.weekly.Contents[0].ChecksumAlgorithm = [];
  slots.archive.Contents[1].Size = 0;
  const result = coverage(churches, slots, "production");
  assert.equal(result.missingAll, 1);
  assert.equal(result.missingWeekly, 1);
  assert.equal(result.missingArchive, 1);
  assert.equal(coverage(churches, slots, "demo").missingAll, 2);
});
test("refuses partial pages and duplicate directory rows", () => {
  const slots = fixture();
  assert.throws(() => coverage(churches.concat(churches), slots, "production"), /Invalid directory/);
  slots.weekly.NextToken = "private";
  assert.throws(() => coverage(churches, slots, "production"), /Incomplete backup listing/);
});
