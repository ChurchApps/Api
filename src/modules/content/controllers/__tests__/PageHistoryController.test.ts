import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { PageHistory } from "../../models/index.js";

mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../../helpers/TreeHelper.js", { exports: { TreeHelper: {} } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } bumpSiteCache() {} } } });

const { PageHistoryController } = await import("../PageHistoryController.js");

const req = {} as express.Request;
const res = {} as express.Response;

// Production: GET /content/pageHistory/page/:pageId returned 50 full page snapshots; for large pages the JSON passed
// Lambda's 6MB response limit (LAMBDA_RUNTIME 413) and the editor's undo history failed to load.
const LAMBDA_LIMIT = 6291556;

function make(rows: PageHistory[]) {
  const repos = { pageHistory: { loadForPage: mock.fn(async () => rows), loadForBlock: mock.fn(async () => rows) } };
  const controller = new PageHistoryController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: { churchId: string; checkAccess: () => boolean }) => unknown) => action({ churchId: "c1", checkAccess: () => true })
  });
  return controller;
}

const history = (count: number, snapshotBytes: number) =>
  Array.from({ length: count }, (_, i) => ({ id: "h" + i, pageId: "p1", snapshotJSON: JSON.stringify({ html: "x".repeat(snapshotBytes) }), createdDate: new Date(2026, 9, 17, 12, 60 - i) }));

describe("PageHistoryController list size", () => {
  it("keeps the page history response under Lambda's limit, newest entries first", async () => {
    const result = (await make(history(50, 200_000)).getForPage("p1", req, res)) as PageHistory[];
    assert.ok(JSON.stringify(result).length < LAMBDA_LIMIT);
    assert.equal(result[0].id, "h0");
    assert.ok(result.length > 1);
  });

  it("does the same for block history", async () => {
    const result = await make(history(50, 200_000)).getForBlock("b1", req, res);
    assert.ok(JSON.stringify(result).length < LAMBDA_LIMIT);
  });

  it("returns everything when it fits", async () => {
    assert.equal(((await make(history(50, 1_000)).getForPage("p1", req, res)) as PageHistory[]).length, 50);
  });

  it("still returns the newest entry when it alone is large", async () => {
    assert.equal(((await make(history(3, 3_000_000)).getForPage("p1", req, res)) as PageHistory[]).length, 1);
  });
});
