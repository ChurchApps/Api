import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { ListRuleCondition } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

const applyOne = mock.fn((data: unknown[]) => data);
const getDb = mock.fn();

// The giving gateway reads its own database; stub it with donors keyed by church so the test needs no DB.
const donorsByChurch: Record<string, string[]> = {};
const loadDonorPersonIds = mock.fn(async (churchId: string, _fundId: string | null, _start: Date, _end: Date): Promise<string[]> => donorsByChurch[churchId] || []);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getAttendanceModuleGateway: () => ({ loadAttendeePersonIds: async (): Promise<string[]> => [] }),
    getGivingModuleGateway: () => ({ loadDonorPersonIds })
  }
});
mock.module("../PersonConditionHelper.js", { exports: { PersonConditionHelper: { applyOne, usesThisMonth: () => false } } });
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "generated" } } });

const { ListRuleHelper } = await import("../ListRuleHelper.js");

const peopleByChurch: Record<string, { id: string }[]> = {
  ch1: [{ id: "p1" }, { id: "p2" }, { id: "p3" }],
  ch2: [{ id: "q1" }, { id: "q2" }]
};

const loadAll = mock.fn(async (churchId: string) => peopleByChurch[churchId] || []);
const repos = Object.assign({} as Repos, { person: { loadAll } });

const evalGiving = (churchId: string, condition: Partial<ListRuleCondition>) =>
  ListRuleHelper.evaluate(churchId, { match: "all", conditions: [{ provider: "giving", field: "donated", from: "2026-01-01", to: "2026-03-31", ...condition }] }, undefined, repos);

describe("giving list rule: has not donated", () => {
  beforeEach(() => {
    // jest.clearAllMocks()
    for (const fn of [loadDonorPersonIds, applyOne, getDb, loadAll]) fn.mock.resetCalls();
    donorsByChurch.ch1 = ["p2"];
    donorsByChurch.ch2 = ["q1"];
  });

  it("excludes people who gave in the range and keeps everyone who did not", async () => {
    const ids = await evalGiving("ch1", { operator: "notIn" });
    assert.deepEqual(ids.sort(), ["p1", "p3"]);
    const [, fundId, start, end] = loadDonorPersonIds.mock.calls[0].arguments;
    assert.equal(fundId, null);
    assert.deepEqual(start, new Date("2026-01-01"));
    assert.deepEqual(end, new Date("2026-03-31"));
  });

  it("passes the chosen fund to the donor lookup", async () => {
    await evalGiving("ch1", { operator: "notIn", entityId: "fund1" });
    assert.equal(loadDonorPersonIds.mock.calls[0].arguments[1], "fund1");
  });

  it("returns everyone when nobody gave in the range", async () => {
    donorsByChurch.ch1 = [];
    assert.deepEqual((await evalGiving("ch1", { operator: "notIn" })).sort(), ["p1", "p2", "p3"]);
  });

  it("stays inside the caller's church for both the donors and the people", async () => {
    // A ch1 person id showing up as a ch2 donor must not leak into ch2's result, and vice versa.
    donorsByChurch.ch2 = ["q1", "p1"];
    const ids = await evalGiving("ch2", { operator: "notIn" });
    assert.deepEqual(ids, ["q2"]);
    assert.equal(loadDonorPersonIds.mock.calls.every((call) => call.arguments[0] === "ch2"), true);
    assert.equal(loadAll.mock.calls.every((call) => call.arguments[0] === "ch2"), true);
  });

  it("keeps the existing has-donated rule returning the donors", async () => {
    assert.deepEqual(await evalGiving("ch1", {}), ["p2"]);
  });
});
