import "reflect-metadata";
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
const getPeopleIds = jest.fn(async (): Promise<string[]> => ["p1"]);
const evaluate = jest.fn(async (): Promise<string[]> => ["p1"]);
jest.mock("../../helpers/index", () => {
  const actual = jest.requireActual("../../helpers/ListRuleHelper");
  return {
    Permissions: { people: { view: { contentType: "People", action: "View" }, edit: { contentType: "People", action: "Edit" } }, donations: { view: { contentType: "Donations", action: "View" } } },
    ListRuleHelper: {
      usesGiving: actual.ListRuleHelper.usesGiving.bind(actual.ListRuleHelper),
      usesRestrictedFields: actual.ListRuleHelper.usesRestrictedFields.bind(actual.ListRuleHelper),
      getPeopleIds,
      evaluate
    }
  };
});
jest.mock("../../../../shared/modules/index", () => ({ getAttendanceModuleGateway: jest.fn(), getGivingModuleGateway: jest.fn() }));
jest.mock("../../helpers/PersonConditionHelper", () => ({ PersonConditionHelper: { applyOne: jest.fn(), usesThisMonth: () => false } }));
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, UniqueIdHelper: { shortId: () => "generated" } }));

import express from "express";
import { ListController } from "../ListController.js";
import type { List, ListRuleGroup } from "../../models/index.js";

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const bgRules: ListRuleGroup = { match: "all", conditions: [{ provider: "field", entityId: "bg", operator: "equals", value: "Cleared" }] };
const STORED: Record<string, List> = { bg: { id: "bg", churchId: "c1", name: "Cleared", scope: "shared", rules: bgRules } as List };

function setup(perms: string[]) {
  const au = { id: "u1", personId: "per1", churchId: "c1", permissions: perms, checkAccess: (p: { contentType: string; action: string }) => perms.includes(`${p.contentType}__${p.action}`) };
  const repos = {
    list: { load: jest.fn(async (_c: string, id: string) => STORED[id]), save: jest.fn(async (l: List) => ({ ...l, id: l.id || "new" })) },
    person: { loadByIds: jest.fn(async (): Promise<unknown[]> => [{ id: "p1" }]), convertAllToModelWithPermissions: jest.fn((_c: string, d: unknown[]) => d) },
    customField: {
      loadByIds: jest.fn(async () => [{ id: "bg", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) }]),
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
  beforeEach(() => jest.clearAllMocks());

  it("refuses preview, people and save without the field's view permission", async () => {
    const { controller, repos } = setup(staff);
    expect(((await controller.preview({ body: { rules: bgRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res)) as JsonResult).status).toBe(403);
    expect(((await controller.getPeople("bg", {} as express.Request, res)) as JsonResult).status).toBe(403);
    expect(((await controller.save({ body: [{ name: "Cleared", rules: bgRules }] } as express.Request<{}, {}, List[]>, res)) as JsonResult).status).toBe(403);
    expect(evaluate).not.toHaveBeenCalled();
    expect(getPeopleIds).not.toHaveBeenCalled();
    expect(repos.list.save).not.toHaveBeenCalled();
  });

  it("allows them with the field's view permission", async () => {
    const { controller, repos } = setup(confidential);
    expect(await controller.preview({ body: { rules: bgRules } } as express.Request<{}, {}, { rules: ListRuleGroup }>, res)).toEqual([{ id: "p1" }]);
    expect(await controller.getPeople("bg", {} as express.Request, res)).toEqual([{ id: "p1" }]);
    await controller.save({ body: [{ name: "Cleared", rules: bgRules }] } as express.Request<{}, {}, List[]>, res);
    expect(repos.list.save).toHaveBeenCalledTimes(1);
  });
});
