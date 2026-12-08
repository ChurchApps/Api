import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { GlobalStyle } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } bumpSiteCache() {} } } });

const { GlobalStyleController } = await import("../GlobalStyleController.js");

function makeController() {
  const repos = {
    globalStyle: {
      save: mock.fn(async (s: GlobalStyle) => ({ ...s, id: s.id ?? "gs1" })),
      convertAllToModel: (_churchId: string, rows: GlobalStyle[]) => rows
    }
  };
  const au = { churchId: "c1", checkAccess: () => true };
  const controller = new GlobalStyleController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return { controller, repos };
}

describe("GlobalStyleController.save", () => {
  it("saves an array of styles", async () => {
    const { controller, repos } = makeController();
    const result = await controller.save({ body: [{ palette: "{}" }] } as express.Request, {} as express.Response);
    assertCalledWithMatching(repos.globalStyle.save, { churchId: "c1", siteId: "" });
    assert.equal((result as unknown[]).length, 1);
  });

  // Production 500 (fix-log-errors 2026-10-10): "req.body.forEach is not a function" on a single-object body.
  it("accepts a single style object", async () => {
    const { controller, repos } = makeController();
    const result = await controller.save({ body: { palette: "{}", siteId: "s1" } } as express.Request, {} as express.Response);
    assertCalledWithMatching(repos.globalStyle.save, { churchId: "c1", siteId: "s1" });
    assert.equal((result as unknown[]).length, 1);
  });
});
