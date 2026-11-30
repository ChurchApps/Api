import "reflect-metadata";

// Cut the heavy value-imports so the unit under test loads without a DB/Environment/apihelper (ESM) bootstrap.
jest.mock("../../../../shared/modules/index", () => ({
  getAttendanceModuleGateway: () => ({ loadAttendeePersonIds: async (): Promise<string[]> => [] }),
  getGivingModuleGateway: () => ({ loadDonorPersonIds: async (): Promise<string[]> => [] })
}));
jest.mock("../PersonConditionHelper", () => ({
  PersonConditionHelper: {
    apply: (data: Record<string, unknown>[], conditions: SearchCondition[]) => conditions.reduce((rows: Record<string, unknown>[], c) => rows.filter((r) => String(r[c.field]) === String(c.value)), data),
    applyOne: jest.fn((data: Record<string, unknown>[]) => data),
    usesThisMonth: (conditions: SearchCondition[]) => conditions.some((c) => c.value === "thisMonth")
  }
}));
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, UniqueIdHelper: { shortId: () => "generated" } }));

import { ListRuleHelper } from "../ListRuleHelper";
import { PersonConditionHelper } from "../PersonConditionHelper";
import { PersonFieldValueRepo } from "../../repositories/PersonFieldValueRepo";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";
import { getDb } from "../../db/index";
import type { PersonField, PersonFieldValue, SearchCondition } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";
function mockRepos(field: PersonField | null, values: PersonFieldValue[]) {
  return Object.assign({} as Repos, {
    personField: { load: jest.fn().mockResolvedValue(field) },
    personFieldValue: { loadForField: jest.fn().mockResolvedValue(values) }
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
    expect(await evalOne(field, values, "contains", "world")).toEqual(["p1"]);
    expect(await evalOne(field, values, "equals", "hello world")).toEqual(["p1"]);
  });

  it("matches numbers with greaterThan", async () => {
    const field = { id: "f1", fieldType: "Whole Number" };
    const values = [
      { personId: "p1", value: "10" },
      { personId: "p2", value: "3" }
    ];
    expect(await evalOne(field, values, "greaterThan", "5")).toEqual(["p1"]);
  });

  it("matches dates with greaterThan", async () => {
    const field = { id: "f1", fieldType: "Date" };
    const values = [
      { personId: "p1", value: "2026-06-15" },
      { personId: "p2", value: "2025-01-01" }
    ];
    expect(await evalOne(field, values, "greaterThan", "2026-01-01")).toEqual(["p1"]);
  });

  it("returns nobody when the field definition is missing", async () => {
    const repos = mockRepos(null, [{ personId: "p1", value: "x" }]);
    const rules = { match: "all" as const, conditions: [{ provider: "field" as const, entityId: "missing", operator: "contains", value: "x" }] };
    expect(await ListRuleHelper.evaluate("ch1", rules, undefined, repos)).toEqual([]);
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

    expect(result.map((p) => p.id)).toEqual(["p1"]);
  });

  it("matches nobody when the custom field is unknown", async () => {
    const data = [{ id: "p1", lastName: "Smith" }];
    const repos = mockRepos(null, []);
    const fieldConditions = [{ field: "personField_missing", operator: "equals" as const, value: "Yes" }];
    const result = await ListRuleHelper.filterByFieldConditions("ch1", data, fieldConditions, repos);
    expect(result).toEqual([]);
  });
});

// Person field values now live in customFieldValues (entityType "person"); upsert keeps its legacy contract.
describe("PersonFieldValueRepo.upsert (blank clears the row)", () => {
  let memDb: InMemoryMembershipDb;
  const rows = () => memDb.rows("customFieldValues");

  beforeEach(async () => {
    memDb = new InMemoryMembershipDb();
    (getDb as jest.Mock).mockReturnValue(memDb);
    await memDb.insertInto("customFields").values({ id: "f1", churchId: "ch1", entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text", configJson: null, source: "ui", packId: null, archived: false, sort: 0 }).execute();
  });

  it("creates a new row when no value exists yet", async () => {
    const saved = await new PersonFieldValueRepo().upsert("ch1", "p1", "f1", "hello");
    expect(saved).toEqual({ churchId: "ch1", personId: "p1", fieldId: "f1", value: "hello" });
    expect(rows()).toEqual([expect.objectContaining({ entityType: "person", entityId: "p1", fieldId: "f1", fieldKey: "shirt", value: "hello" })]);
  });

  it("updates the existing row when a value already exists", async () => {
    const repo = new PersonFieldValueRepo();
    await repo.upsert("ch1", "p1", "f1", "hello");
    const updated = await repo.upsert("ch1", "p1", "f1", "updated");
    expect(updated).toMatchObject({ value: "updated" });
    expect(rows()).toHaveLength(1);
  });

  it("deletes the existing row when the value is blank", async () => {
    const repo = new PersonFieldValueRepo();
    await repo.upsert("ch1", "p1", "f1", "hello");
    expect(await repo.upsert("ch1", "p1", "f1", "")).toBeNull();
    expect(rows()).toEqual([]);
  });

  it("does nothing when clearing a value that never existed", async () => {
    expect(await new PersonFieldValueRepo().upsert("ch1", "p1", "f1", "")).toBeNull();
    expect(rows()).toEqual([]);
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
    person: { loadAll: jest.fn().mockResolvedValue(people) },
    groupMember: { loadForGroup: jest.fn().mockResolvedValue([{ personId: "kid" }]) }
  });

  it("replaces matches with the adults of their households", async () => {
    expect((await ListRuleHelper.evaluate("ch1", groupRules, "adults", repos)).sort()).toEqual(["dad", "mom"]);
  });

  it("still adds children or the whole household for the other modes", async () => {
    expect((await ListRuleHelper.evaluate("ch1", groupRules, "household", repos)).sort()).toEqual(["dad", "grandma", "kid", "mom"]);
    expect((await ListRuleHelper.evaluate("ch1", groupRules, "children", repos)).sort()).toEqual(["kid"]);
  });
});

describe("this month person conditions", () => {
  it("evaluates with the church's time zone", async () => {
    const repos = Object.assign({} as Repos, {
      person: { loadAll: jest.fn().mockResolvedValue([{ id: "p1" }]) },
      church: { loadById: jest.fn().mockResolvedValue({ timeZone: "America/Chicago" }) }
    });
    const rules = { match: "all" as const, conditions: [{ provider: "person" as const, field: "birthMonth", operator: "equals", value: "thisMonth" }] };
    await ListRuleHelper.evaluate("ch1", rules, undefined, repos);
    expect(PersonConditionHelper.applyOne).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ value: "thisMonth" }), "America/Chicago");
    expect(repos.church.loadById).toHaveBeenCalledWith("ch1");
  });
});
