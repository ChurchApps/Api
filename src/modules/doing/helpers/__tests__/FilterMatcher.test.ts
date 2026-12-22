import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FilterMatcher, FilterNode } from "../FilterMatcher.js";

const fund = (operator: string, value: string): FilterNode => ({ type: "condition", field: "fundDonation.fundId", operator, value });
const matches = (funds: string[], node: FilterNode) => FilterMatcher.matches({ "fundDonation.fundId": funds }, node);

// A split gift carries one fund id per fund row.
describe("FilterMatcher with a list fact", () => {
  it("matches \"is\" on the first, the second or the only fund of a gift", () => {
    assert.equal(matches(["general"], fund("=", "general")), true);
    assert.equal(matches(["general", "building"], fund("=", "general")), true);
    assert.equal(matches(["general", "building"], fund("=", "building")), true);
    assert.equal(matches(["general", "building"], fund("=", "missions")), false);
  });

  it("matches \"is one of\" when any fund of the gift is listed", () => {
    assert.equal(matches(["general", "building"], fund("in", "building, missions")), true);
    assert.equal(matches(["general"], fund("in", "building,missions")), false);
  });

  it("matches \"is not\" only when no fund of the gift is that fund", () => {
    assert.equal(matches(["general"], fund("!=", "building")), true);
    assert.equal(matches(["building"], fund("!=", "building")), false);
    assert.equal(matches(["general", "building"], fund("!=", "building")), false);
    assert.equal(matches(["general", "missions"], fund("!=", "building")), true);
  });

  it("matches \"is not one of\" only when no fund of the gift is listed", () => {
    assert.equal(matches(["general", "building"], fund("notIn", "building,missions")), false);
    assert.equal(matches(["general", "youth"], fund("notIn", "building,missions")), true);
  });

  it("treats a gift with no fund rows as having no fund", () => {
    assert.equal(matches([], fund("=", "general")), false);
    assert.equal(matches([], fund("!=", "general")), true);
  });

  it("combines fund conditions with AND and OR", () => {
    const both: FilterNode = { type: "group", conjunction: "AND", children: [fund("=", "general"), fund("=", "building")] };
    const either: FilterNode = { type: "group", conjunction: "OR", children: [fund("=", "general"), fund("=", "building")] };
    assert.equal(matches(["general", "building"], both), true);
    assert.equal(matches(["general"], both), false);
    assert.equal(matches(["building"], either), true);
    assert.equal(matches(["missions"], either), false);
  });
});
