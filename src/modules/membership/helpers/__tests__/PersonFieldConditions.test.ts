import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import type { PersonField, PersonFieldValue, SearchCondition } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Cut the heavy value-imports so the unit under test loads without a DB/Environment/apihelper (ESM) bootstrap.
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getAttendanceModuleGateway: () => ({ loadAttendeePersonIds: async (): Promise<string[]> => [] }),
    getGivingModuleGateway: () => ({ loadDonorPersonIds: async (): Promise<string[]> => [] })
  }
});
mock.module("../PersonConditionHelper.js", {
  exports: {
    PersonConditionHelper: {
      apply: (data: Record<string, unknown>[], conditions: SearchCondition[]) => conditions.reduce((rows: Record<string, unknown>[], c) => rows.filter((r) => String(r[c.field]) === String(c.value)), data),
      applyOne: mock.fn((data: Record<string, unknown>[]) => data),
      usesThisMonth: (conditions: SearchCondition[]) => conditions.some((c) => c.value === "thisMonth")
    }
  }
});
const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "generated" } } });

const { ListRuleHelper } = await import("../ListRuleHelper.js");
const { PersonConditionHelper } = await import("../PersonConditionHelper.js");
const { PersonFieldValueRepo } = await import("../../repositories/PersonFieldValueRepo.js");
function mockRepos(field: PersonField | null, values: PersonFieldValue[]) {
  return Object.assign({} as Repos, {
    personField: { load: mock.fn(async () => field) },
    personFieldValue: { loadForField: mock.fn(async () => values) }
  });
}

async function evalOne(field: PersonField, values: PersonFieldValue[], operator: string, value: string): Promise<string[]> {
  const repos = mockRepos(field, values);
  const rules = { match: "all" as const, conditions: [{ provider: "field" as const, entityId: "f1", operator, value }] };
  return ListRuleHelper.evaluate("ch1", rules, undefined, repos);
}

describe("evalField (custom-field list-rule provider)", () => {
  it("matches text 'contains' and 'equals'", async () => {
    const field = { id: "f1", fieldType: "Textbox" };
    const values = [
      { personId: "p1", value: "Hello World" },
      { personId: "p2", value: "Goodbye" }
    ];
    assert.deepEqual(await evalOne(field, values, "contains", "world"), ["p1"]);
    assert.deepEqual(await evalOne(field, values, "equals", "hello world"), ["p1"]);
  });

  it("matches numbers with greaterThan", async () => {
    const field = { id: "f1", fieldType: "Whole Number" };
    const values = [
      { personId: "p1", value: "10" },
      { personId: "p2", value: "3" }
    ];
    assert.deepEqual(await evalOne(field, values, "greaterThan", "5"), ["p1"]);
  });

  it("matches dates with greaterThan", async () => {
    const field = { id: "f1", fieldType: "Date" };
    const values = [
      { personId: "p1", value: "2026-06-15" },
      { personId: "p2", value: "2025-01-01" }
    ];
    assert.deepEqual(await evalOne(field, values, "greaterThan", "2026-01-01"), ["p1"]);
  });

  it("returns nobody when the field definition is missing", async () => {
    const repos = mockRepos(null, [{ personId: "p1", value: "x" }]);
    const rules = { match: "all" as const, conditions: [{ provider: "field" as const, entityId: "missing", operator: "contains", value: "x" }] };
    assert.deepEqual(await ListRuleHelper.evaluate("ch1", rules, undefined, repos), []);
  });
});

describe("advancedSearch personField branch (AND-intersection)", () => {
  it("intersects a custom-field condition with a standard person condition", async () => {
    const data = [
      { id: "p1", lastName: "Smith" },
      { id: "p2", lastName: "Jones" },
      { id: "p3", lastName: "Smith" }
    ];
    const field = { id: "f1", fieldType: "Textbox" };
    const values = [
      { personId: "p1", value: "Yes" },
      { personId: "p2", value: "Yes" },
      { personId: "p3", value: "No" }
    ];
    const repos = mockRepos(field, values);

    const fieldConditions = [{ field: "personField_f1", operator: "equals" as const, value: "Yes" }];
    const standardConditions = [{ field: "lastName", operator: "equals" as const, value: "Smith" }];

    // Mirrors PersonController.advancedSearch: field-conditions filtered first, then standard person-conditions.
    let result: { id: string; lastName: string }[] = await ListRuleHelper.filterByFieldConditions("ch1", data, fieldConditions, repos);
    result = PersonConditionHelper.apply(result, standardConditions);

    assert.deepEqual(result.map((p) => p.id), ["p1"]);
  });

  it("matches nobody when the custom field is unknown", async () => {
    const data = [{ id: "p1", lastName: "Smith" }];
    const repos = mockRepos(null, []);
    const fieldConditions = [{ field: "personField_missing", operator: "equals" as const, value: "Yes" }];
    const result = await ListRuleHelper.filterByFieldConditions("ch1", data, fieldConditions, repos);
    assert.deepEqual(result, []);
  });
});

// Person field values now live in customFieldValues (entityType "person"); upsert keeps its legacy contract.
describe("PersonFieldValueRepo.upsert (blank clears the row)", () => {
  let memDb: InMemoryMembershipDb;
  const rows = () => memDb.rows("customFieldValues");

  beforeEach(async () => {
    memDb = new InMemoryMembershipDb();
    getDb.mock.mockImplementation(() => memDb);
    await memDb.insertInto("customFields").values({ id: "f1", churchId: "ch1", entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text", configJson: null, source: "ui", packId: null, archived: false, sort: 0 }).execute();
  });

  it("creates a new row when no value exists yet", async () => {
    const saved = await new PersonFieldValueRepo().upsert("ch1", "p1", "f1", "hello");
    assert.deepEqual(saved, { id: undefined, churchId: "ch1", personId: "p1", fieldId: "f1", value: "hello" });
    assert.equal(rows().length, 1);
    assertObjectContains(rows()[0], { entityType: "person", entityId: "p1", fieldId: "f1", fieldKey: "shirt", value: "hello" });
  });

  it("updates the existing row when a value already exists", async () => {
    const repo = new PersonFieldValueRepo();
    await repo.upsert("ch1", "p1", "f1", "hello");
    const updated = await repo.upsert("ch1", "p1", "f1", "updated");
    assertObjectContains(updated, { value: "updated" });
    assert.equal(rows().length, 1);
  });

  it("deletes the existing row when the value is blank", async () => {
    const repo = new PersonFieldValueRepo();
    await repo.upsert("ch1", "p1", "f1", "hello");
    assert.equal(await repo.upsert("ch1", "p1", "f1", ""), null);
    assert.deepEqual(rows(), []);
  });

  it("does nothing when clearing a value that never existed", async () => {
    assert.equal(await new PersonFieldValueRepo().upsert("ch1", "p1", "f1", ""), null);
    assert.deepEqual(rows(), []);
  });
});

describe("household inclusion", () => {
  const people = [
    { id: "dad", householdId: "h1", householdRole: "Head" },
    { id: "mom", householdId: "h1", householdRole: "Spouse" },
    { id: "kid", householdId: "h1", householdRole: "Child" },
    { id: "grandma", householdId: "h1", householdRole: "Other" },
    { id: "neighbor", householdId: "h2", householdRole: "Head" }
  ];
  const groupRules = { match: "all" as const, conditions: [{ provider: "group" as const, entityId: "g1" }] };
  const repos = Object.assign({} as Repos, {
    person: { loadAll: mock.fn(async () => people) },
    groupMember: { loadForGroup: mock.fn(async () => [{ personId: "kid" }]) }
  });

  it("replaces matches with the adults of their households", async () => {
    assert.deepEqual((await ListRuleHelper.evaluate("ch1", groupRules, "adults", repos)).sort(), ["dad", "mom"]);
  });

  it("still adds children or the whole household for the other modes", async () => {
    assert.deepEqual((await ListRuleHelper.evaluate("ch1", groupRules, "household", repos)).sort(), ["dad", "grandma", "kid", "mom"]);
    assert.deepEqual((await ListRuleHelper.evaluate("ch1", groupRules, "children", repos)).sort(), ["kid"]);
  });
});

describe("this month person conditions", () => {
  it("evaluates with the church's time zone", async () => {
    const repos = Object.assign({} as Repos, {
      person: { loadAll: mock.fn(async () => [{ id: "p1" }]) },
      church: { loadById: mock.fn(async () => ({ timeZone: "America/Chicago" })) }
    });
    const rules = { match: "all" as const, conditions: [{ provider: "person" as const, field: "birthMonth", operator: "equals", value: "thisMonth" }] };
    await ListRuleHelper.evaluate("ch1", rules, undefined, repos);
    const lastArgs = (PersonConditionHelper.applyOne as unknown as { mock: { calls: { arguments: unknown[] }[] } }).mock.calls.at(-1)?.arguments;
    assert.equal(lastArgs?.length, 3);
    assert.ok(Array.isArray(lastArgs[0]));
    assertObjectContains(lastArgs[1], { value: "thisMonth" });
    assert.equal(lastArgs[2], "America/Chicago");
    assertCalledWith(repos.church.loadById, "ch1");
  });
});
