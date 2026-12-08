import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { PersonFieldValue } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { people: { view: "peopleView", edit: "peopleEdit" } } } });
mock.module("../../models/index.js", { exports: {} });

const { PersonFieldValueController } = await import("../PersonFieldValueController.js");

const req = {} as express.Request;
const res = {} as express.Response;

function fieldValueController(access: string[]) {
  const rows = [{ id: "v1", churchId: "c1", personId: "p1", fieldId: "f1", value: "2024-05-01" }];
  const repos = {
    personFieldValue: {
      loadForField: mock.fn(async () => rows),
      convertAllToModel: mock.fn((_churchId: string, data: PersonFieldValue[]) => data.map((d) => ({ ...d })))
    },
    customField: {
      loadById: mock.fn(async (_c: string, id: string) => (id === "f1" ? { id: "f1", churchId: "c1", entityType: "person", keyName: "first_visit", configJson: null } : null)),
      convertToModel: (row: unknown) => row
    }
  };
  const au = { id: "u1", churchId: "c1", checkAccess: (perm: string) => access.includes(perm) };
  const controller = new PersonFieldValueController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, rows };
}

// ChurchAppsSupport#1193: the People list loads a custom field's values for every person to show it as a column.
describe("PersonFieldValueController getForField", () => {
  it("returns the field's values scoped to the caller's church", async () => {
    const { controller, repos, rows } = fieldValueController(["peopleView"]);
    assert.equal(typeof controller.getForField, "function");
    const result = await controller.getForField("f1", req, res);
    assertCalledWith(repos.personFieldValue.loadForField, "c1", "f1");
    assertCalledWith(repos.personFieldValue.convertAllToModel, "c1", rows);
    assert.deepEqual(result, rows);
  });

  it("requires people view access", async () => {
    const { controller, repos } = fieldValueController([]);
    assert.equal(typeof controller.getForField, "function");
    const result = (await controller.getForField("f1", req, res)) as { status: number };
    assert.equal(result.status, 401);
    assert.equal(repos.personFieldValue.loadForField.mock.callCount(), 0);
  });
});
