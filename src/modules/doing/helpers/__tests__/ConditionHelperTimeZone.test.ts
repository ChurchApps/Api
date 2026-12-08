import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Condition } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const loadIdsMatchingCondition = mock.fn(async (..._args: unknown[]) => ["PER1"]);
const loadChurch = mock.fn(async () => ({ id: "CHU1", timeZone: "America/Los_Angeles" }));
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadIdsMatchingCondition, loadChurch }), getGivingModuleGateway: undefined } });

const { ConditionHelper } = await import("../ConditionHelper.js");

describe("ConditionHelper person-date conditions use the church's today", () => {
  beforeEach(() => {
    // The scheduler runs at 05:00 UTC, which is still Oct 22 in Los Angeles.
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-23T05:00:00Z") });
  });
  afterEach(() => mock.timers.reset());

  it("resolves Birth Date day of month = Today to the church-local day without changing the stored condition", async () => {
    const condition: Condition = { churchId: "CHU1", field: "birthDate", operator: "=", value: "{currentDay}", fieldData: JSON.stringify({ datePart: "dayOfMonth" }) };
    const [result] = await ConditionHelper.getPeopleIdsMatchingConditions([condition]);
    assertCalledWithMatching(loadIdsMatchingCondition, { field: "birthDate", value: "22" });
    assert.deepEqual(result.matchingIds, ["PER1"]);
    assert.equal(condition.value, "{currentDay}");
  });
});
