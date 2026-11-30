import "reflect-metadata";
jest.mock("../../../../shared/modules/index", () => ({ getAttendanceModuleGateway: jest.fn(), getGivingModuleGateway: jest.fn() }));
jest.mock("../PersonConditionHelper", () => ({ PersonConditionHelper: { applyOne: jest.fn(), usesThisMonth: () => false } }));
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));

import { ListRuleHelper } from "../ListRuleHelper";
import type { List, ListRuleGroup } from "../../models";
import type { Repos } from "../../repositories";

// A list rule on a custom field reveals who has which value, so it needs the field's view permission,
// including through a list that references another list.
const FIELDS = [
  { id: "shirt", churchId: "c1", entityType: "person", keyName: "shirt", configJson: null as string | null },
  { id: "bg", churchId: "c1", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) }
];
const fieldRule = (fieldId: string): ListRuleGroup => ({ match: "all", conditions: [{ provider: "field", entityId: fieldId, operator: "equals", value: "x" }] });
const LISTS: Record<string, List> = {
  bgList: { id: "bgList", churchId: "c1", scope: "shared", rules: fieldRule("bg") } as List,
  wrapper: { id: "wrapper", churchId: "c1", scope: "shared", rules: { match: "any", conditions: [], groups: [{ match: "all", conditions: [{ provider: "list", entityId: "bgList" }] }] } } as List,
  loopA: { id: "loopA", churchId: "c1", scope: "shared", rules: { match: "all", conditions: [{ provider: "list", entityId: "loopB" }] } } as List,
  loopB: { id: "loopB", churchId: "c1", scope: "shared", rules: { match: "all", conditions: [{ provider: "list", entityId: "loopA" }] } } as List
};

const repos = {
  list: { load: jest.fn(async (_c: string, id: string) => LISTS[id]) },
  customField: {
    loadByIds: jest.fn(async (_c: string, ids: string[]) => FIELDS.filter((f) => ids.includes(f.id))),
    convertAllToModel: (rows: typeof FIELDS) => rows.map((r) => ({ ...r, config: r.configJson ? JSON.parse(r.configJson) : null }))
  }
} as unknown as Repos;

const user = (perms: string[]) => ({
  permissions: perms,
  checkAccess: (p: { apiName?: string; contentType: string; action: string }) => perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`)
}) as never;
const staff = user(["People__View", "People__Edit"]);
const confidential = user(["People__View", "People__Edit", "People__View Confidential Notes"]);

describe("ListRuleHelper.usesRestrictedFields", () => {
  it("flags a field rule the caller can't view, and passes one they can", async () => {
    expect(await ListRuleHelper.usesRestrictedFields("c1", fieldRule("bg"), staff, repos)).toBe(true);
    expect(await ListRuleHelper.usesRestrictedFields("c1", fieldRule("bg"), confidential, repos)).toBe(false);
    expect(await ListRuleHelper.usesRestrictedFields("c1", fieldRule("shirt"), staff, repos)).toBe(false);
  });

  it("also catches personField_<id> conditions and nested groups", async () => {
    const rules: ListRuleGroup = { match: "all", conditions: [], groups: [{ match: "any", conditions: [{ provider: "person", field: "personField_bg", operator: "equals", value: "x" }] }] };
    expect(await ListRuleHelper.usesRestrictedFields("c1", rules, staff, repos)).toBe(true);
  });

  it("follows referenced lists, without looping", async () => {
    expect(await ListRuleHelper.usesRestrictedFields("c1", LISTS.wrapper.rules, staff, repos)).toBe(true);
    expect(await ListRuleHelper.usesRestrictedFields("c1", LISTS.wrapper.rules, confidential, repos)).toBe(false);
    expect(await ListRuleHelper.usesRestrictedFields("c1", LISTS.loopA.rules, staff, repos)).toBe(false);
  });

  it("is false for rules without custom fields, and for no rules", async () => {
    expect(await ListRuleHelper.usesRestrictedFields("c1", { match: "all", conditions: [{ provider: "person", field: "membershipStatus", operator: "equals", value: "Member" }] }, staff, repos)).toBe(false);
    expect(await ListRuleHelper.usesRestrictedFields("c1", undefined, staff, repos)).toBe(false);
  });
});
