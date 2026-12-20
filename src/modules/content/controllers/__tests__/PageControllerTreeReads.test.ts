import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Block, Page, Section } from "../../models/index.js";

// Public page trees are read through one storage round trip per query. Independent reads must overlap.
const events: string[] = [];
const timed = <T>(name: string, value: () => T) => mock.fn(async () => {
  events.push("start " + name);
  await new Promise((r) => setTimeout(r, 5));
  events.push("end " + name);
  return value();
});

const insertBlocks = mock.fn(async (_s: Section[], _e: unknown[], _c: string, _site: string, _footer?: Block[]) => {});
const TreeHelper = {
  populateAnswers: () => {},
  buildTree: (sections: Section[]) => sections,
  insertBlocks,
  loadFooterBlocks: timed("footer", () => [{ id: "foot1", blockType: "footerBlock", siteId: "" }] as Block[])
};
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../helpers/TreeHelper.js", { exports: { TreeHelper } });
const pageVisibilityHelper = await import("../../helpers/PageVisibilityHelper.js");
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: { contentType: "Content", action: "Edit" } } }, ...pageVisibilityHelper } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } bumpSiteCache() {} authUser(): unknown { return null; } } } });

const { PageController2 } = await import("../PageController.js");

function setup(page: Page) {
  events.length = 0;
  insertBlocks.mock.resetCalls();
  TreeHelper.loadFooterBlocks.mock.resetCalls();
  const repos = {
    page: {
      loadByUrl: mock.fn(async () => page),
      load: mock.fn(async () => page),
      loadPublished: timed("snapshot", () => ({ publishedJSON: JSON.stringify({ sections: [{ id: "snap1", elements: [] }] }) }))
    },
    section: { loadForPage: timed("sections", () => [{ id: "s1", pageId: "pg1", sort: 1 }]) },
    element: { loadForPage: timed("elements", () => [{ id: "e1", sectionId: "s1", sort: 1 }]) }
  };
  const controller = new PageController2();
  Object.assign(controller, { repos, actionWrapperAnon: (_q: express.Request, _r: express.Response, action: () => unknown) => action(), authUser: () => null });
  return { controller, repos };
}

const get = (controller: InstanceType<typeof PageController2>) => controller.getTree("c1", { query: { url: "home", siteId: "site1" } } as unknown as express.Request, {} as express.Response) as Promise<Page>;
const startedBeforeEnd = (a: string, b: string) => events.indexOf("start " + a) >= 0 && events.indexOf("start " + a) < events.indexOf("end " + b);

describe("PageController2.getTree overlapping storage reads", () => {
  it("loads the published snapshot and the footer blocks together", async () => {
    const { controller } = setup({ id: "pg1", url: "/home", visibility: "everyone", siteId: "site1", publishedAt: new Date() });
    const result = await get(controller);
    assert.ok(startedBeforeEnd("footer", "snapshot"), events.join(", "));
    assert.equal(result.sections[0].id, "snap1");
    // The footer blocks it loaded are handed to insertBlocks instead of being read again.
    assert.equal(TreeHelper.loadFooterBlocks.mock.calls[0].arguments[1], "site1");
    assert.deepEqual(insertBlocks.mock.calls[0].arguments[4], [{ id: "foot1", blockType: "footerBlock", siteId: "" }]);
  });

  it("loads sections, elements and footer blocks together for an unpublished page", async () => {
    const { controller } = setup({ id: "pg1", url: "/home", visibility: "everyone", siteId: "site1" });
    const result = await get(controller);
    assert.ok(startedBeforeEnd("elements", "sections"), events.join(", "));
    assert.ok(startedBeforeEnd("footer", "sections"), events.join(", "));
    assert.equal(result.sections[0].id, "s1");
    assert.equal(insertBlocks.mock.callCount(), 1);
  });
});
