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
    Permissions: { people: { view: { contentType: "People", action: "View" }, edit: { contentType: "People", action: "Edit" } }, donations: { view: { contentType: "Donations", action: "View" } } },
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
const bgRules: ListRuleGroup = { match: "all", conditions: [{ provider: "field", entityId: "bg", operator: "equals", value: "Cleared" }] };
const STORED: Record<string, List> = { bg: { id: "bg", churchId: "c1", name: "Cleared", scope: "shared", rules: bgRules } as List };

function setup(perms: string[]) {
  const au = { id: "u1", personId: "per1", churchId: "c1", permissions: perms, checkAccess: (p: { contentType: string; action: string }) => perms.includes(`${p.contentType}__${p.action}`) };
  const repos = {
    list: { load: mock.fn(async (_c: string, id: string) => STORED[id]), save: mock.fn(async (l: List) => ({ ...l, id: l.id || "new" })) },
    person: { loadByIds: mock.fn(async (): Promise<unknown[]> => [{ id: "p1" }]), convertAllToModelWithPermissions: mock.fn((_c: string, d: unknown[]) => d) },
    customField: {
      loadByIds: mock.fn(async () => [{ id: "bg", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) }]),
      convertAllToModel: (rows: { configJson: string }[]) => rows.map((r) => ({ ...r, config: JSON.parse(r.configJson) }))
    }
  };
  const controller = new ListController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const staff = ["People__View", "People__Edit"];
const confidential = [...staff, "People__View Confidential Notes"];

describe("ListController: rules on restricted custom fields", () => {
  // jest.clearAllMocks()
  beforeEach(() => { getPeopleIds.mock.resetCalls(); evaluate.mock.resetCalls(); });

  it("refuses preview, people and save without the field's view permission", async () => {
    const { controller, repos } = setup(staff);
    assert.equal(((await controller.preview({ body: { rules: bgRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res)) as JsonResult).status, 403);
    assert.equal(((await controller.getPeople("bg", {} as express.Request, res)) as JsonResult).status, 403);
    assert.equal(((await controller.save({ body: [{ name: "Cleared", rules: bgRules }] } as express.Request<{}, {}, List[]>, res)) as JsonResult).status, 403);
    assert.equal(evaluate.mock.callCount(), 0);
    assert.equal(getPeopleIds.mock.callCount(), 0);
    assert.equal(repos.list.save.mock.callCount(), 0);
  });

  it("allows them with the field's view permission", async () => {
    const { controller, repos } = setup(confidential);
    assert.deepEqual(await controller.preview({ body: { rules: bgRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res), [{ id: "p1" }]);
    assert.deepEqual(await controller.getPeople("bg", {} as express.Request, res), [{ id: "p1" }]);
    await controller.save({ body: [{ name: "Cleared", rules: bgRules }] } as express.Request<{}, {}, List[]>, res);
    assert.equal(repos.list.save.mock.callCount(), 1);
  });
});
