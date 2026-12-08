import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Condition } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { tasks: { admin: "tasks.admin", view: "tasks.view" }, donations: { view: "donations.view" } } } });

const { ConditionController } = await import("../ConditionController.js");

type JsonOut = { obj: unknown; status: number };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// Permissions are mocked as plain strings, so perms holds those strings.
function makeController(perms: unknown[], existing: Partial<Condition> | null = null) {
  const repos = {
    condition: {
      save: mock.fn(async (c: Condition) => ({ ...c, id: c.id || "CON1" })),
      delete: mock.fn((..._args: unknown[]) => undefined),
      load: mock.fn(async () => existing)
    }
  };
  const au = { churchId: "CHU1", checkAccess: (p: IPermission) => perms.includes(p) };
  const controller = new ConditionController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action(au as AuthenticatedUser);
  return { controller, repos };
}

const giving = { conjunctionId: "CNJ1", field: "giving", operator: "lapsed", fieldData: JSON.stringify({ regularWeeks: 12, minWeeks: 3, lapsedWeeks: 3 }) };

describe("ConditionController giving conditions", () => {
  it("rejects saving a giving condition without donations View", async () => {
    const { controller, repos } = makeController(["tasks.admin"]);
    const result = (await controller.save(req({ body: [giving] }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.condition.save.mock.callCount(), 0);
  });

  it("rejects changing an existing giving condition to another field without donations View", async () => {
    const { controller, repos } = makeController(["tasks.admin"], { id: "CON9", churchId: "CHU1", field: "giving" });
    const result = (await controller.save(req({ body: [{ id: "CON9", conjunctionId: "CNJ1", field: "displayName", operator: "=", value: "x" }] }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.condition.save.mock.callCount(), 0);
  });

  it("rejects deleting a giving condition without donations View", async () => {
    const { controller, repos } = makeController(["tasks.admin"], { id: "CON9", churchId: "CHU1", field: "giving" });
    const result = (await controller.delete("CON9", req({}), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.condition.delete.mock.callCount(), 0);
  });

  it("saves and deletes giving conditions for someone with tasks admin and donations View", async () => {
    const { controller, repos } = makeController(["tasks.admin", "donations.view"], { id: "CON9", churchId: "CHU1", field: "giving" });
    const saved = (await controller.save(req({ body: [giving] }), res)) as Condition[];
    assertObjectContains(saved[0], { churchId: "CHU1", field: "giving" });
    await controller.delete("CON9", req({}), res);
    assertCalledWith(repos.condition.delete, "CHU1", "CON9");
  });

  it("still saves other conditions with only tasks admin", async () => {
    const { controller, repos } = makeController(["tasks.admin"]);
    await controller.save(req({ body: [{ conjunctionId: "CNJ1", field: "displayName", operator: "=", value: "Donald" }] }), res);
    assert.equal(repos.condition.save.mock.callCount(), 1);
  });
});
