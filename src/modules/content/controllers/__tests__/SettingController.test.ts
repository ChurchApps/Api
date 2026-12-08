import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Setting } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { settings: { edit: "settingsEdit" }, content: { edit: "contentEdit" } }, Environment: { contentRoot: "https://cdn.test" } } });
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: { store: mock.fn() } } });

const { ContentSettingController } = await import("../SettingController.js");

type JsonResult = { obj: unknown; status: number };
type TestUser = { id: string; churchId: string; checkAccess: (p: string) => boolean };

const req = (body?: unknown) => ({ body } as express.Request);
const res = {} as express.Response;

function makeController(au: TestUser) {
  const repos = { setting: { loadUser: mock.fn(async (): Promise<Setting[]> => []), save: mock.fn(async (s: Setting) => s), deleteForUser: mock.fn(), convertAllToModel: (_c: string, d: Setting[]) => d } };
  const controller = new ContentSettingController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestUser) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("ContentSettingController /my", () => {
  it("rejects anonymous read, write and delete", async () => {
    const { controller, repos } = makeController({ id: "", churchId: "", checkAccess: () => false });
    assert.equal((((await controller.my(req(), res)) as JsonResult).status), 401);
    assert.equal((((await controller.postMy(req([{ keyName: "x", value: "data:image/png;base64,AA==" }]), res)) as JsonResult).status), 401);
    assert.equal((((await controller.delete("s1", req(), res)) as JsonResult).status), 401);
    assert.equal(repos.setting.save.mock.callCount(), 0);
    assert.equal(repos.setting.deleteForUser.mock.callCount(), 0);
  });

  it("reads the signed-in user's settings", async () => {
    const { controller, repos } = makeController({ id: "u1", churchId: "c1", checkAccess: () => false });
    await controller.my(req(), res);
    assertCalledWith(repos.setting.loadUser, "c1", "u1");
  });
});

describe("ContentSettingController save", () => {
  const can = (...perms: string[]) => ({ id: "u1", churchId: "c1", checkAccess: (p: string) => perms.includes(p) });
  const footer = [{ keyName: "blogFooterHtml", value: "<div></div>", public: 1 }];

  it("refuses the blog footer HTML without content edit, since it runs on the public site", async () => {
    const { controller, repos } = makeController(can("settingsEdit"));
    const result = (await controller.post(req(footer), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.setting.save.mock.callCount(), 0);
  });

  it("saves the blog footer HTML for someone who holds both permissions", async () => {
    const { controller, repos } = makeController(can("settingsEdit", "contentEdit"));
    await controller.post(req(footer), res);
    assertCalledWithMatching(repos.setting.save, { keyName: "blogFooterHtml", churchId: "c1" });
  });

  it("still saves ordinary settings with settings edit alone", async () => {
    const { controller, repos } = makeController(can("settingsEdit"));
    await controller.post(req([{ keyName: "hidePublicSite", value: "true" }]), res);
    assertCalledWithMatching(repos.setting.save, { keyName: "hidePublicSite", churchId: "c1" });
  });
});
