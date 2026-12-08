import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Report } from "../../models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: (arr: Record<string, unknown>[], key: string, value: unknown) => arr.find((a) => a[key] === value) } } });

const { ReportResultHelper } = await import("../ReportResultHelper.js");

describe("ReportResultHelper.combineResults", () => {
  it("joins each main row to its own related rows by joinConditions", () => {
    const report: Report = {
      queries: [
        { keyName: "main", value: [{ groupId: "g1", personId: "p1" }, { groupId: "g2", personId: "p2" }] },
        { keyName: "people", joinConditions: [{ parent: "personId", child: "id" }], value: [{ id: "p1", displayName: "Ann" }, { id: "p2", displayName: "Bob" }] },
        { keyName: "groups", joinConditions: [{ parent: "groupId", child: "id" }], value: [{ id: "g1", groupName: "Choir" }, { id: "g2", groupName: "Youth" }] }
      ]
    };
    const rows = ReportResultHelper.combineResults(report);
    assertObjectContains(rows[0], { "people.displayName": "Ann", "groups.groupName": "Choir", displayName: "Ann", groupName: "Choir", id: "p1" });
    assertObjectContains(rows[1], { "people.displayName": "Bob", "groups.groupName": "Youth", displayName: "Bob", groupName: "Youth", id: "p2" });
  });

  it("leaves main rows untouched by queries without joinConditions", () => {
    const report: Report = { queries: [{ keyName: "groups", value: [{ id: "g1" }] }, { keyName: "main", value: [{ week: "2026-01-04", visits: 3 }] }] };
    assert.deepEqual(ReportResultHelper.combineResults(report), [{ week: "2026-01-04", visits: 3 }]);
  });
});
