import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { WorkflowStepAction } from "../../models/index.js";

// A workflow step's setField action writes its custom field on every card that enters the step, so saving a new or
// changed one needs the field's own edit permission, as list setField actions do.
const FIELDS: Record<string, { id: string; churchId: string; entityType: string; keyName: string; configJson: string }> = {
  bg: { id: "bg", churchId: "c1", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { edit: "MembershipApi.Settings.Edit" } }) },
  shirt: { id: "shirt", churchId: "c1", entityType: "person", keyName: "shirt", configJson: "{}" },
  fundNote: { id: "fundNote", churchId: "c1", entityType: "fund", keyName: "fundNote", configJson: "{}" }
};
const membershipRepos = {
  customField: {
    loadByIds: mock.fn(async (churchId: string, ids: string[]) => ids.map((id) => FIELDS[id]).filter((f) => f && f.churchId === churchId)),
    convertAllToModel: (rows: { configJson: string }[]) => rows.map((r) => ({ ...r, config: JSON.parse(r.configJson) }))
  }
};
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => membershipRepos } } });
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });

const { WorkflowStepActionController } = await import("../WorkflowStepActionController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const tasksAdmin = ["Tasks__Admin", "People__View", "People__Edit"];
const STORED: Record<string, WorkflowStepAction> = { a1: { id: "a1", churchId: "c1", stepId: "s1", actionType: "setField", config: JSON.stringify({ field: "personField_bg", value: "Cleared" }) } };

function setup(perms: string[]) {
  const au = { id: "u1", personId: "per1", churchId: "c1", permissions: perms, checkAccess: (p: { contentType: string; action: string }) => perms.includes(`${p.contentType}__${p.action}`) };
  const repos = {
    workflowStep: { load: mock.fn(async () => ({ id: "s1", workflowId: "w1" })) },
    workflow: { load: mock.fn(async () => ({ id: "w1", workflowType: "" })) },
    workflowStepAction: {
      load: mock.fn(async (churchId: string, id: string) => (churchId === "c1" ? STORED[id] ?? null : null)),
      save: mock.fn(async (a: WorkflowStepAction) => ({ ...a, id: a.id || "new" }))
    }
  };
  const controller = new WorkflowStepActionController();
  Object.assign(controller, { repos, actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
  return { controller, repos };
}

const setField = (field: string, id?: string): WorkflowStepAction => ({ id, stepId: "s1", actionType: "setField", config: JSON.stringify({ field, value: "Cleared" }) });
const save = (controller: InstanceType<typeof WorkflowStepActionController>, actions: WorkflowStepAction[]) => controller.save({ body: actions } as express.Request<{}, {}, WorkflowStepAction[]>, res);

describe("WorkflowStepActionController: setField actions on custom fields", () => {
  it("refuses a new setField action on a field the caller can't edit", async () => {
    const { controller, repos } = setup(tasksAdmin);
    assert.equal(((await save(controller, [setField("personField_bg")])) as JsonResult).status, 403);
    assert.equal(repos.workflowStepAction.save.mock.callCount(), 0);
  });

  it("refuses changing an existing action to such a field", async () => {
    const { controller, repos } = setup(tasksAdmin);
    const changed = { ...STORED.a1, config: JSON.stringify({ field: "personField_bg", value: "Other" }) };
    assert.equal(((await save(controller, [changed])) as JsonResult).status, 403);
    assert.equal(repos.workflowStepAction.save.mock.callCount(), 0);
  });

  it("refuses a field that is not a person field in the church", async () => {
    for (const field of ["personField_elsewhere", "personField_fundNote", "personField_"]) {
      const { controller, repos } = setup(tasksAdmin);
      assert.equal(((await save(controller, [setField(field)])) as JsonResult).status, 400, field);
      assert.equal(repos.workflowStepAction.save.mock.callCount(), 0);
    }
  });

  it("saves it when the caller may edit the field", async () => {
    for (const [perms, field] of [[tasksAdmin, "personField_shirt"], [[...tasksAdmin, "Settings__Edit"], "personField_bg"], [tasksAdmin, "membershipStatus"]] as const) {
      const { controller, repos } = setup([...perms]);
      await save(controller, [setField(field)]);
      assert.equal(repos.workflowStepAction.save.mock.callCount(), 1, field);
    }
  });

  it("keeps saving a step whose unchanged setField action was made by someone else", async () => {
    const { controller, repos } = setup(tasksAdmin);
    await save(controller, [{ ...STORED.a1 }, { stepId: "s1", actionType: "addNote", config: "{}" }]);
    assert.equal(repos.workflowStepAction.save.mock.callCount(), 2);
  });
});

describe("WorkflowStepActionController: actions need the author's own permission", () => {
  const NEEDS: [string, string][] = [["sendEmail", "Group Members__Edit"], ["addToGroup", "Group Members__Edit"], ["removeFromGroup", "Group Members__Edit"], ["sendText", "Texting__Send"], ["recordAttendance", "Attendance__Edit"], ["webhook", "Settings__Edit"]];

  it("refuses a new action the author could not do by hand, and saves it once they can", async () => {
    for (const [actionType, perm] of NEEDS) {
      const action = { stepId: "s1", actionType, config: "{}" };
      const denied = setup(tasksAdmin);
      assert.equal(((await save(denied.controller, [action])) as JsonResult).status, 401, actionType);
      assert.equal(denied.repos.workflowStepAction.save.mock.callCount(), 0);
      const allowed = setup([...tasksAdmin, perm]);
      await save(allowed.controller, [action]);
      assert.equal(allowed.repos.workflowStepAction.save.mock.callCount(), 1, actionType);
    }
  });

  it("keeps saving one that someone else added, but not after it is changed or moved", async () => {
    STORED.t1 = { id: "t1", churchId: "c1", stepId: "s1", actionType: "sendText", config: JSON.stringify({ message: "Hi" }) };
    const { controller, repos } = setup(tasksAdmin);
    await save(controller, [{ ...STORED.t1, sort: 3 }]);
    assert.equal(repos.workflowStepAction.save.mock.callCount(), 1);
    for (const change of [{ config: JSON.stringify({ message: "Bye" }) }, { stepId: "s2" }]) assert.equal(((await save(controller, [{ ...STORED.t1, ...change }])) as JsonResult).status, 401);
  });
});
