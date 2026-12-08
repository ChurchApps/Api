import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type express from "express";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { settings: { edit: "settingsEdit" } }, FileStorageHelper: {}, Environment: {} } });
mock.module("../../models/index.js", { exports: {} });
mock.module("@churchapps/apihelper", { exports: {} });

const { MembershipSettingController } = await import("../SettingController.js");

const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

function settingController(access: string[]) {
  const repos = { setting: { delete: mock.fn(async (..._args: unknown[]) => {}) } };
  const au = { id: "u1", churchId: "c1", checkAccess: (perm: string) => access.includes(perm) };
  const controller = new MembershipSettingController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

// ChurchAppsSupport#1150: B1Admin disables grade promotion with DELETE /membership/settings/:id.
describe("MembershipSettingController delete", () => {
  it("deletes the setting scoped to the caller's church", async () => {
    const { controller, repos } = settingController(["settingsEdit"]);
    assert.equal(typeof controller.delete, "function");
    await controller.delete("s1", req, res);
    assertCalledWith(repos.setting.delete, "c1", "s1");
  });

  it("requires settings edit access", async () => {
    const { controller, repos } = settingController([]);
    assert.equal(typeof controller.delete, "function");
    const result = (await controller.delete("s1", req, res)) as { status: number };
    assert.equal(result.status, 401);
    assert.equal(repos.setting.delete.mock.callCount(), 0);
  });
});
