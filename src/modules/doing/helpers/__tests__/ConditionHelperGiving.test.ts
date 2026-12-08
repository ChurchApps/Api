import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Condition } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const loadChurch = mock.fn(async () => ({ id: "CHU1", timeZone: "America/Los_Angeles" }));
const loadLapsedRegularGiverIds = mock.fn(async (..._args: unknown[]) => ["PER1"]);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadChurch }),
    getGivingModuleGateway: () => ({ loadLapsedRegularGiverIds })
  }
});

const { ConditionHelper } = await import("../ConditionHelper.js");

describe("ConditionHelper giving conditions", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-27T05:00:00Z") });
  });
  afterEach(() => mock.timers.reset());

  it("asks the giving module for lapsed regular givers as of the church's today", async () => {
    const condition: Condition = { churchId: "CHU1", field: "giving", operator: "lapsed", fieldData: JSON.stringify({ regularWeeks: 10, minWeeks: 4, lapsedWeeks: 2 }) };
    const [result] = await ConditionHelper.getPeopleIdsMatchingConditions([condition]);
    assertCalledWith(loadLapsedRegularGiverIds, "CHU1", "2026-10-26", { regularWeeks: 10, minWeeks: 4, lapsedWeeks: 2 });
    assert.deepEqual(result.matchingIds, ["PER1"]);
  });
});
