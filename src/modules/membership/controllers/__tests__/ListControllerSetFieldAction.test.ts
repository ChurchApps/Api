import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { List, ListRuleGroup } from "../../models/index.js";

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
      getPeopleIds: mock.fn(),
      evaluate: mock.fn()
    }
  }
});

const { ListController } = await import("../ListController.js");

// An auto-refresh list's setField action writes the field nightly, so saving it needs the field's own edit permission.
type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const rules: ListRuleGroup = { match: "all", conditions: [{ provider: "person", entityId: "gender", operator: "equals", value: "Female" }] };
const FIELDS: Record<string, { id: string; entityType: string; keyName: string; configJson: string }> = {
  bg: { id: "bg", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { edit: "MembershipApi.Settings.Edit" } }) },
  shirt: { id: "shirt", entityType: "person", keyName: "shirt", configJson: "{}" }
};

function setup(perms: string[]) {
  const au = { id: "u1", personId: "per1", churchId: "c1", permissions: perms, checkAccess: (p: { contentType: string; action: string }) => perms.includes(`${p.contentType}__${p.action}`) };
  const repos = {
    list: { load: mock.fn(), save: mock.fn(async (l: List) => ({ ...l, id: l.id || "new" })) },
    customField: {
      loadByIds: mock.fn(async (_c: string, ids: string[]) => ids.map((id) => FIELDS[id]).filter(Boolean)),
      convertAllToModel: (rows: { configJson: string }[]) => rows.map((r) => ({ ...r, config: JSON.parse(r.configJson) }))
    }
  };
  const controller = new ListController();
  Object.assign(controller, { repos, actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
  return { controller, repos };
}

const listSetting = (fieldId: string): List => ({ name: "Auto", rules, autoRefresh: true, actions: [{ type: "setField", field: "personField_" + fieldId, value: "Cleared" }] } as List);
const save = (controller: InstanceType<typeof ListController>, list: List) => controller.save({ body: [list] } as express.Request<{}, {}, List[]>, res);
const staff = ["People__View", "People__Edit"];

describe("ListController: setField actions on custom fields", () => {
  it("refuses a setField action on a field the caller can't edit", async () => {
    const { controller, repos } = setup(staff);
    assert.equal(((await save(controller, listSetting("bg"))) as JsonResult).status, 403);
    assert.equal(repos.list.save.mock.callCount(), 0);
  });

  it("refuses a setField action on a field that is not in the church", async () => {
    const { controller, repos } = setup(staff);
    assert.equal(((await save(controller, listSetting("elsewhere"))) as JsonResult).status, 400);
    assert.equal(repos.list.save.mock.callCount(), 0);
  });

  it("saves it when the caller may edit the field", async () => {
    for (const [perms, field] of [[staff, "shirt"], [[...staff, "Settings__Edit"], "bg"]] as const) {
      const { controller, repos } = setup([...perms]);
      await save(controller, listSetting(field));
      assert.equal(repos.list.save.mock.callCount(), 1);
    }
  });
});
