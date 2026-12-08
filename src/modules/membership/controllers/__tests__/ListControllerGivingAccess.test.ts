import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { List, ListRuleGroup } from "../../models/index.js";

const getPeopleIds = mock.fn(async (): Promise<string[]> => ["p1"]);
const evaluate = mock.fn(async (): Promise<string[]> => ["p1"]);
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getAttendanceModuleGateway: mock.fn(), getGivingModuleGateway: mock.fn() } });
mock.module("../../helpers/PersonConditionHelper.js", { exports: { PersonConditionHelper: { applyOne: mock.fn(), usesThisMonth: () => false } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "generated" } } });
// jest.requireActual: the real ListRuleHelper, loaded after the mocks it depends on.
const actual = await import("../../helpers/ListRuleHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, donations: { view: "donationsView" } },
    ListRuleHelper: {
      usesGiving: actual.ListRuleHelper.usesGiving.bind(actual.ListRuleHelper),
      usesRestrictedFields: actual.ListRuleHelper.usesRestrictedFields.bind(actual.ListRuleHelper),
      getPeopleIds,
      evaluate
    }
  }
});

const { ListController } = await import("../ListController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;

const givingRules: ListRuleGroup = { match: "all", conditions: [{ provider: "giving", field: "donated", operator: "notIn", daysAgo: 90 }] };
const personRules: ListRuleGroup = { match: "all", conditions: [{ provider: "person", field: "membershipStatus", operator: "equals", value: "Member" }] };
// A list that only references another list whose rules use giving.
const nestedRules: ListRuleGroup = { match: "any", conditions: [], groups: [{ match: "all", conditions: [{ provider: "list", entityId: "givers" }] }] };

const storedLists: Record<string, List> = {
  givers: { id: "givers", churchId: "c1", name: "Givers", scope: "shared", rules: givingRules } as List,
  members: { id: "members", churchId: "c1", name: "Members", scope: "shared", rules: personRules } as List,
  nested: { id: "nested", churchId: "c1", name: "Nested", scope: "shared", rules: nestedRules } as List
};

function setup(granted: string[]) {
  const au = { id: "u1", personId: "per1", churchId: "c1", checkAccess: (p: string) => granted.includes(p) };
  const repos = {
    list: { load: mock.fn(async (_c: string, id: string) => storedLists[id]), save: mock.fn(async (l: List) => ({ ...l, id: l.id || "new" })) },
    person: { loadByIds: mock.fn(async (): Promise<unknown[]> => [{ id: "p1" }]), convertAllToModelWithPermissions: mock.fn((_c: string, d: unknown[]) => d) },
    customField: { loadByIds: mock.fn(async (): Promise<unknown[]> => []), convertAllToModel: (rows: unknown[]) => rows }
  };
  const controller = new ListController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const staff = ["peopleView", "peopleEdit"];
const finance = [...staff, "donationsView"];

describe("ListController: giving rules need donation view", () => {
  // jest.clearAllMocks()
  beforeEach(() => { getPeopleIds.mock.resetCalls(); evaluate.mock.resetCalls(); });

  it("refuses to save a list with a giving rule without donation view", async () => {
    const { controller, repos } = setup(staff);
    const result = (await controller.save({ body: [{ name: "Lapsed", rules: givingRules }] } as express.Request<{}, {}, List[]>, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.list.save.mock.callCount(), 0);
  });

  it("refuses to save a list that references a giving list without donation view", async () => {
    const { controller, repos } = setup(staff);
    const result = (await controller.save({ body: [{ name: "Sneaky", rules: nestedRules }] } as express.Request<{}, {}, List[]>, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.list.save.mock.callCount(), 0);
  });

  it("saves a giving list for someone with donation view", async () => {
    const { controller, repos } = setup(finance);
    await controller.save({ body: [{ name: "Lapsed", rules: givingRules }] } as express.Request<{}, {}, List[]>, res);
    assert.equal(repos.list.save.mock.callCount(), 1);
  });

  it("still saves lists without giving rules for staff without donation view", async () => {
    const { controller, repos } = setup(staff);
    await controller.save({ body: [{ name: "Members", rules: personRules }, { name: "Static" }] } as express.Request<{}, {}, List[]>, res);
    assert.equal(repos.list.save.mock.callCount(), 2);
  });

  it("refuses to preview or load the people of a giving list without donation view", async () => {
    const { controller } = setup(staff);
    const preview = (await controller.preview({ body: { rules: givingRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res)) as JsonResult;
    assert.equal(preview.status, 401);
    assert.equal(evaluate.mock.callCount(), 0);
    for (const id of ["givers", "nested"]) {
      const people = (await controller.getPeople(id, {} as express.Request, res)) as JsonResult;
      assert.equal(people.status, 401);
    }
    assert.equal(getPeopleIds.mock.callCount(), 0);
  });

  it("evaluates giving lists for donation viewers and non-giving lists for everyone with people view", async () => {
    assert.deepEqual(await setup(finance).controller.getPeople("givers", {} as express.Request, res), [{ id: "p1" }]);
    assert.deepEqual(await setup(staff).controller.getPeople("members", {} as express.Request, res), [{ id: "p1" }]);
    assert.deepEqual(await setup(staff).controller.preview({ body: { rules: personRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res), [{ id: "p1" }]);
    assert.equal(getPeopleIds.mock.callCount(), 2);
  });
});
