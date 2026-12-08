import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Condition, Conjunction } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";

mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: {} } });
mock.module("../ConditionHelper.js", { exports: { ConditionHelper: { getPeopleIdsMatchingConditions: async (c: Condition[]) => c } } });
mock.module("@churchapps/apihelper", {
  exports: {
    ArrayHelper: {
      getOne: (arr: Record<string, unknown>[], prop: string, value: unknown) => arr.find((a) => a[prop] === value) || null,
      getAll: (arr: Record<string, unknown>[], prop: string, value: unknown) => arr.filter((a) => a[prop] === value)
    }
  }
});

const { ConjunctionHelper } = await import("../ConjunctionHelper.js");

const and = (...sets: string[][]) => ({ groupType: "AND", conditions: sets.map((matchingIds) => ({ matchingIds })), conjunctions: [] }) as Conjunction;

describe("ConjunctionHelper.getPeopleFromTree AND", () => {
  it("stays empty once an intersection is empty", () => {
    assert.deepEqual(ConjunctionHelper.getPeopleFromTree(and(["p1"], ["p2"], ["p3", "p1"])), []);
  });

  it("treats * as no constraint instead of replacing the intersection", () => {
    assert.deepEqual(ConjunctionHelper.getPeopleFromTree(and(["p1", "p2"], ["*"], ["p2", "p3"])), ["p2"]);
    assert.deepEqual(ConjunctionHelper.getPeopleFromTree(and(["*"], ["*"])), ["*"]);
  });

  it("does not mutate a condition's own matchingIds", () => {
    const tree = and(["p1", "p2"], ["p2"]);
    ConjunctionHelper.getPeopleFromTree(tree);
    assert.deepEqual(tree.conditions[0].matchingIds, ["p1", "p2"]);
  });
});

describe("ConjunctionHelper.getPeopleIdsForStepRoute", () => {
  const repos = (conjunctions: Partial<Conjunction>[], conditions: Condition[]) =>
    ({
      conjunction: { loadForStepRoute: async (_churchId: string, _stepRouteId: string) => conjunctions },
      condition: { loadForStepRoute: async (_churchId: string, _stepRouteId: string) => conditions }
    }) as Repos;

  it("matches everyone when the route has no conditions", async () => {
    assert.deepEqual(await ConjunctionHelper.getPeopleIdsForStepRoute("c1", "r1", repos([], [])), ["*"]);
    assert.equal(await ConjunctionHelper.personMatchesStepRoute("c1", "r1", "p1", repos([], [])), true);
  });

  it("matches everyone when the route only has an empty root group", async () => {
    const conjunctions = [{ id: "j1", parentId: "", groupType: "AND" }];
    assert.deepEqual(await ConjunctionHelper.getPeopleIdsForStepRoute("c1", "r1", repos(conjunctions, [])), ["*"]);
  });

  it("still filters when the route has conditions", async () => {
    const conjunctions = [{ id: "j1", parentId: "", groupType: "AND" }];
    const conditions = [{ id: "d1", conjunctionId: "j1", matchingIds: ["p2"] }];
    assert.equal(await ConjunctionHelper.personMatchesStepRoute("c1", "r1", "p1", repos(conjunctions, conditions)), false);
    assert.equal(await ConjunctionHelper.personMatchesStepRoute("c1", "r1", "p2", repos(conjunctions, conditions)), true);
  });
});
