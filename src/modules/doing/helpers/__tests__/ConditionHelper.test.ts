import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Condition } from "../../models/index.js";
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}), getGivingModuleGateway: () => ({}) } });

const { ConditionHelper } = await import("../ConditionHelper.js");

const today = { iso: "2026-09-23", dayOfMonth: 23, dayOfWeek: 4, month: 9 };
const cond = (operator: string, value: string, datePart?: string): Condition => ({ field: "today", operator, value, fieldData: datePart ? JSON.stringify({ datePart }) : undefined });

describe("ConditionHelper today conditions", () => {
  it("matches a date equal to the church's today", () => {
    assert.equal(ConditionHelper.evalSimpleCondition(cond("=", "2026-09-23"), today), true);
    assert.equal(ConditionHelper.evalSimpleCondition(cond("=", "2026-09-24"), today), false);
    assert.equal(ConditionHelper.evalSimpleCondition(cond("<", "2026-09-24"), today), true);
  });

  it("uses the church-local day parts", () => {
    assert.equal(ConditionHelper.evalSimpleCondition(cond("=", "23", "dayOfMonth"), today), true);
    assert.equal(ConditionHelper.evalSimpleCondition(cond("=", "4", "dayOfWeek"), today), true);
    assert.equal(ConditionHelper.evalSimpleCondition(cond("=", "9", "month"), today), true);
  });
});

describe("ConditionHelper relative date values", () => {
  const oct = { iso: "2026-10-22", dayOfMonth: 22, dayOfWeek: 5, month: 10 };
  const jan = { iso: "2026-01-05", dayOfMonth: 5, dayOfWeek: 2, month: 1 };
  const dec = { iso: "2026-12-31", dayOfMonth: 31, dayOfWeek: 5, month: 12 };

  it("resolves today's day and month from the church's date", () => {
    assert.equal(ConditionHelper.resolveRelativeValue("{currentDay}", oct), "22");
    assert.equal(ConditionHelper.resolveRelativeValue("{currentMonth}", oct), "10");
  });

  it("treats {previousMonth} the same as {prevMonth} and wraps the year", () => {
    assert.equal(ConditionHelper.resolveRelativeValue("{previousMonth}", jan), "12");
    assert.equal(ConditionHelper.resolveRelativeValue("{prevMonth}", jan), "12");
    assert.equal(ConditionHelper.resolveRelativeValue("{previousMonth}", oct), "9");
    assert.equal(ConditionHelper.resolveRelativeValue("{nextMonth}", dec), "1");
  });

  it("leaves plain values alone", () => {
    assert.equal(ConditionHelper.resolveRelativeValue("15", oct), "15");
    assert.equal(ConditionHelper.resolveRelativeValue(undefined, oct), undefined);
  });
});
