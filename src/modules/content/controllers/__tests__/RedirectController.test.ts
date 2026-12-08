import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Redirect } from "../../models/index.js";
import type { RedirectController as RedirectControllerType } from "../RedirectController.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } bumpSiteCache() {} } } });

const { RedirectController } = await import("../RedirectController.js");

type JsonResult = { obj: unknown; status: number };

function makeController(overrides: { checkAccess?: boolean; count?: number } = {}) {
  const saved: Redirect[] = [];
  const repos = {
    redirect: {
      save: mock.fn(async (r: Redirect) => { saved.push(r); return r; }),
      count: mock.fn(async () => overrides.count ?? 0)
    }
  };
  const au = { churchId: "c1", checkAccess: () => overrides.checkAccess ?? true };
  const controller = new RedirectController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, saved };
}

const run = async (controller: RedirectControllerType, body: Redirect[]) =>
  (await controller.save({ body } as express.Request, {} as express.Response)) as JsonResult;

describe("RedirectController.save guards", () => {
  it("rejects without content-edit permission", async () => {
    const { controller, repos } = makeController({ checkAccess: false });
    const res = await run(controller, [{ fromPath: "/a", toPath: "/b" }]);
    assert.equal(res.status, 401);
    assert.equal(repos.redirect.save.mock.callCount(), 0);
  });

  it("rejects a redirect whose fromPath equals toPath (case-insensitive)", async () => {
    const { controller, repos } = makeController();
    const res = await run(controller, [{ fromPath: "/About", toPath: "/about" }]);
    assert.equal(res.status, 400);
    assert.equal(repos.redirect.save.mock.callCount(), 0);
  });

  it("rejects missing fromPath or toPath", async () => {
    const { controller } = makeController();
    const res = await run(controller, [{ fromPath: "/a", toPath: "" }]);
    assert.equal(res.status, 400);
  });

  it("rejects creates that would exceed the 200 cap", async () => {
    const { controller, repos } = makeController({ count: 200 });
    const res = await run(controller, [{ fromPath: "/a", toPath: "/b" }]);
    assert.equal(res.status, 400);
    assert.equal(repos.redirect.save.mock.callCount(), 0);
  });

  it("allows updates even at the cap (no new rows)", async () => {
    const { controller, saved } = makeController({ count: 200 });
    await run(controller, [{ id: "x1", fromPath: "/a", toPath: "/b" }]);
    assert.equal(saved.length, 1);
  });

  it("normalizes fromPath and trims toPath before saving", async () => {
    const { controller, saved } = makeController();
    await run(controller, [{ fromPath: "About-Us/", toPath: "  /welcome  " }]);
    assertObjectContains(saved[0], { churchId: "c1", fromPath: "/about-us", toPath: "/welcome" });
  });
});
