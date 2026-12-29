import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { ListRuleGroup } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });

const { ListRuleHelper } = await import("../ListRuleHelper.js");

const loadAll = mock.fn(async (_churchId: string) => [{ id: "p1", lastName: "Clark" }, { id: "p2", lastName: "Clark" }, { id: "p3", lastName: "Davis" }]);
const loadLoginsForChurch = mock.fn(async (_churchId: string) => [{ personId: "p1", email: "a@b.c", registrationDate: new Date() }, { personId: "gone", email: "d@e.f", registrationDate: new Date() }]);
const repos = Object.assign({} as Repos, { person: { loadAll }, userChurch: { loadLoginsForChurch } });
const hasLogin = (value: string) => ({ provider: "person" as const, field: "hasLogin", operator: "equals", value });
const evaluate = (rules: ListRuleGroup) => ListRuleHelper.evaluate("ch1", rules, undefined, repos);

describe("list rule: has login", () => {
  beforeEach(() => loadLoginsForChurch.mock.resetCalls());

  it("splits the church's people into those with and without a login", async () => {
    assert.deepEqual(await evaluate({ match: "all", conditions: [hasLogin("true")] }), ["p1"]);
    assert.deepEqual((await evaluate({ match: "all", conditions: [hasLogin("false")] })).sort(), ["p2", "p3"]);
    assert.equal(loadLoginsForChurch.mock.calls.every((c) => c.arguments[0] === "ch1"), true);
  });

  it("loads the logins once however many conditions use them", async () => {
    const ids = await evaluate({ match: "any", conditions: [hasLogin("true")], groups: [{ match: "all", conditions: [hasLogin("false")] }] });
    assert.deepEqual(ids.sort(), ["p1", "p2", "p3"]);
    assert.equal(loadLoginsForChurch.mock.callCount(), 1);
  });

  it("does not load the logins when no condition uses them", async () => {
    const ids = await evaluate({ match: "all", conditions: [{ provider: "person", field: "lastName", operator: "equals", value: "Clark" }] });
    assert.deepEqual(ids, ["p1", "p2"]);
    assert.equal(loadLoginsForChurch.mock.callCount(), 0);
  });
});
