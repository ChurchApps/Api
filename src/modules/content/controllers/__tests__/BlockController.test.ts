import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAll: () => [], getIds: () => [] } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } bumpSiteCache() {} } } });
mock.module("../../helpers/TreeHelper.js", { exports: { TreeHelper: { populateAnswers: (items: { answers?: unknown; answersJSON?: string }[]) => items.forEach((i) => { i.answers = JSON.parse(i.answersJSON || "{}"); }) } } });

import type { Section } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const { BlockController } = await import("../BlockController.js");

type JsonResult = { obj: unknown; status: number };

const section = (id: string, extra: Partial<Section> = {}) => ({ id, answersJSON: "{}", stylesJSON: "{}", animationsJSON: "{}", ...extra });
const element = (id: string, answers: Record<string, unknown> = {}) => ({ id, answersJSON: JSON.stringify(answers), stylesJSON: "{}", animationsJSON: "{}" });

function makeController(overrides: { checkAccess?: boolean; blockId?: string } = {}) {
  const blockId = overrides.blockId ?? "B";
  const repos = {
    block: { delete: mock.fn(async () => {}) },
    section: {
      loadForBlock: mock.fn(async (_c: string, id: string) => (id === "B" ? [section("bs1")] : [])),
      loadAll: mock.fn(async () => [section("s1", { targetBlockId: "B" }), section("s2"), section("s3", { targetBlockId: "OTHER" })]),
      delete: mock.fn(async () => {})
    },
    element: {
      loadForBlock: mock.fn(async (_c: string, id: string) => (id === "B" ? [element("be1"), element("be2")] : [])),
      loadAll: mock.fn(async () => [element("e1", { targetBlockId: "B" }), element("e2", { text: "hi" }), element("e3", { targetBlockId: "OTHER" })]),
      delete: mock.fn(async () => {})
    }
  };
  const au = { churchId: "c1", checkAccess: () => overrides.checkAccess ?? true };
  const controller = new BlockController();
  const bumpSiteCache = mock.fn();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    bumpSiteCache
  });
  return { controller, repos, bumpSiteCache, blockId };
}

const ids = (fn: { mock: { calls: { arguments: unknown[] }[] } }) => fn.mock.calls.map((c) => c.arguments[1]);

describe("BlockController.delete cascade", () => {
  it("deletes the block's own sections/elements and every consumer of it", async () => {
    const { controller, repos, bumpSiteCache } = makeController();
    const res = await controller.delete("B", {} as express.Request, {} as express.Response);
    assert.deepEqual(res, {});
    assert.deepEqual(ids(repos.element.delete).sort(), ["be1", "be2", "e1"]);
    assert.deepEqual(ids(repos.section.delete).sort(), ["bs1", "s1"]);
    assertCalledWith(repos.block.delete, "c1", "B");
    assert.equal(bumpSiteCache.mock.callCount(), 1);
  });

  it("rejects without content-edit permission and deletes nothing", async () => {
    const { controller, repos, bumpSiteCache } = makeController({ checkAccess: false });
    const res = await controller.delete("B", {} as express.Request, {} as express.Response);
    assert.equal((res as JsonResult).status, 401);
    assert.equal(repos.block.delete.mock.callCount(), 0);
    assert.equal(repos.section.delete.mock.callCount(), 0);
    assert.equal(repos.element.delete.mock.callCount(), 0);
    assert.equal(bumpSiteCache.mock.callCount(), 0);
  });

  it("is a no-op for an unknown block id", async () => {
    const { controller, repos } = makeController();
    const res = await controller.delete("nope", {} as express.Request, {} as express.Response);
    assert.deepEqual(res, {});
    assert.equal(repos.section.delete.mock.callCount(), 0);
    assert.equal(repos.element.delete.mock.callCount(), 0);
  });
});
