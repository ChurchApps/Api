import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Page, Section, Setting } from "../../models/index.js";
import type { PageController2 as PageController2Type } from "../PageController.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
const TreeHelper = {
  populateAnswers: () => {},
  buildTree: (sections: Section[]) => sections,
  insertBlocks: async () => {},
  loadFooterBlocks: async () => [],
  duplicateSection: mock.fn(async (s: Section) => s)
};
mock.module("../../helpers/TreeHelper.js", { exports: { TreeHelper } });
const pageVisibilityHelper = await import("../../helpers/PageVisibilityHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { content: { edit: { contentType: "Content", action: "Edit" } } },
    ...pageVisibilityHelper
  }
});
mock.module("../ContentBaseController.js", {
  exports: {
    ContentBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      bumpSiteCache() {}
      authUser(): unknown { return null; }
    }
  }
});

const { PageController2 } = await import("../PageController.js");

type JsonResult = { obj: unknown; status: number };
// getTree returns either the page tree or a { restricted, visibility } gate marker.
type TreeResult = Page & { restricted?: boolean };
type TestPermission = { contentType: string; action: string };

interface TestAu {
  churchId: string;
  personId: string;
  membershipStatus: string;
  permissions: string[];
  checkAccess: (p: TestPermission) => boolean;
}

const EDIT_PERMISSION = "Content__Edit";

function makeAu(churchId: string, permissions: string[] = [EDIT_PERMISSION]): TestAu {
  return { churchId, personId: "p1", membershipStatus: "Member", permissions, checkAccess: (p: TestPermission) => permissions.includes(p.contentType + "__" + p.action) };
}

function makeController(page: Page, au: TestAu | null = null) {
  const repos = {
    page: {
      load: mock.fn(async () => page),
      loadByUrl: mock.fn(async () => page),
      loadPublished: mock.fn(async () => ({ publishedJSON: JSON.stringify({ sections: [{ id: "snap1", churchId: "c1", pageId: "pg1", sort: 1, elements: [] }] }) }))
    },
    section: { loadForPage: mock.fn(async () => [{ id: "s1", churchId: "c1", pageId: "pg1", sort: 1, elements: [{ id: "e1", churchId: "c1", sectionId: "s1", sort: 1, answersJSON: "{}" }] }]) },
    element: { loadForPage: mock.fn(async () => [{ id: "e1", churchId: "c1", sectionId: "s1", sort: 1, answersJSON: "{}" }]) }
  };
  const controller = new PageController2();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    authUser: () => au
  });
  return { controller, repos };
}

const getTree = async (controller: PageController2Type, query: Record<string, string>, churchId = "c1") => (await controller.getTree(churchId, { query } as express.Request, {} as express.Response)) as TreeResult;

const membersPage = () => ({ id: "pg1", churchId: "c1", url: "/members", visibility: "members", siteId: "site1" });
const publicPage = (extra: Partial<Page> = {}) => ({ id: "pg1", churchId: "c1", url: "/home", visibility: "everyone", siteId: "site1", ...extra });

describe("PageController2.getTree visibility gating", () => {
  it("gates an anonymous ?id= load of a restricted page", async () => {
    const { controller, repos } = makeController(membersPage(), null);
    const result = await getTree(controller, { id: "pg1" });
    assert.deepEqual(result, { restricted: true, visibility: "members" });
    assert.equal(repos.section.loadForPage.mock.callCount(), 0);
  });

  it("strips internal fields from an anonymous ?id= load of a public page", async () => {
    const { controller } = makeController(publicPage({ groupIds: '["g1"]' }), null);
    const result = await getTree(controller, { id: "pg1" });
    assert.equal(result.churchId, undefined);
    assert.equal(result.groupIds, undefined);
    assert.equal(result.sections[0].churchId, undefined);
    assert.equal(result.sections[0].elements[0].churchId, undefined);
  });

  it("keeps section ids on a public url load so the live site can apply section styles (#1326)", async () => {
    const { controller } = makeController(publicPage(), null);
    const result = await getTree(controller, { url: "home" });
    assert.equal(result.sections[0].id, "s1");
    assert.equal(result.sections[0].churchId, undefined);
    assert.equal(result.sections[0].pageId, undefined);
    assert.equal(result.sections[0].sort, undefined);
  });

  it("keeps section ids in the published snapshot served publicly (#1326)", async () => {
    const { controller } = makeController(publicPage({ publishedAt: new Date() }), null);
    const result = await getTree(controller, { url: "home" });
    assert.equal(result.sections[0].id, "snap1");
    assert.equal(result.sections[0].churchId, undefined);
  });

  it("serves the published snapshot for an anonymous ?id= load", async () => {
    const { controller, repos } = makeController(publicPage({ publishedAt: new Date() }), null);
    const result = await getTree(controller, { id: "pg1" });
    assert.ok(repos.page.loadPublished.mock.callCount() > 0);
    assert.equal(repos.section.loadForPage.mock.callCount(), 0);
    assert.equal(result.sections.length, 1);
  });

  it("gives a same-church content editor the unstripped working tree of a restricted page", async () => {
    const page = membersPage();
    const { controller, repos } = makeController(page, makeAu("c1"));
    const result = await getTree(controller, { id: "pg1" });
    assert.equal(result.restricted, undefined);
    assert.equal(result.churchId, "c1");
    assert.equal(result.sections[0].churchId, "c1");
    assert.ok(repos.section.loadForPage.mock.callCount() > 0);
  });

  it("gives an editor the working tree even when the page is published", async () => {
    const { controller, repos } = makeController(publicPage({ publishedAt: new Date() }), makeAu("c1"));
    await getTree(controller, { id: "pg1" });
    assert.equal(repos.page.loadPublished.mock.callCount(), 0);
    assert.ok(repos.section.loadForPage.mock.callCount() > 0);
  });

  it("treats a JWT from another church as public", async () => {
    const { controller } = makeController(membersPage(), makeAu("c2"));
    const result = await getTree(controller, { id: "pg1" });
    assert.deepEqual(result, { restricted: true, visibility: "members" });
  });

  it("treats a same-church JWT without content-edit as public (passes the members gate but is stripped)", async () => {
    const { controller } = makeController(membersPage(), makeAu("c1", []));
    const result = await getTree(controller, { id: "pg1" });
    assert.equal(result.restricted, undefined);
    assert.equal(result.churchId, undefined);
    assert.equal(result.sections[0].churchId, undefined);
  });

  it("gates a same-church non-editor out of a staff-only page", async () => {
    const { controller } = makeController({ ...membersPage(), visibility: "staff" }, makeAu("c1", []));
    const result = await getTree(controller, { id: "pg1" });
    assert.deepEqual(result, { restricted: true, visibility: "staff" });
  });

  it("still gates and strips url-based loads regardless of the JWT", async () => {
    const { controller } = makeController(membersPage(), makeAu("c1"));
    const result = await getTree(controller, { url: "members", id: "pg1" });
    assert.equal(result.restricted, undefined);
    assert.equal(result.churchId, undefined);
  });

  it("gates a url-based load for an anonymous visitor", async () => {
    const { controller } = makeController(membersPage(), null);
    const result = await getTree(controller, { url: "members" });
    assert.deepEqual(result, { restricted: true, visibility: "members" });
  });
});

describe("PageController2.importTree", () => {
  const body = () => ({
    id: "evil",
    churchId: "other",
    title: "Home",
    url: "/home",
    sections: [{ id: "x", churchId: "other", background: "#fff", elements: [{ id: "y", churchId: "other", elementType: "row", answersJSON: "{}", elements: [{ elementType: "column", answersJSON: "{}" }] }] }]
  });
  const run = (au: TestAu, b: Page) => {
    const controller = new PageController2();
    const save = mock.fn(async (p: Page) => ({ ...p, id: "pg9" }));
    Object.assign(controller, {
      repos: { page: { save } },
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestAu) => unknown) => action(au)
    });
    return controller.importTree({ body: b } as express.Request, {} as express.Response).then((result) => ({ result, save }));
  };

  it("rejects callers without content edit", async () => {
    const { result, save } = await run(makeAu("c1", []), body());
    assert.equal(((result as JsonResult).status), 401);
    assert.equal(save.mock.callCount(), 0);
  });

  it("always inserts under the caller's church, ignoring body ids and churchId", async () => {
    TreeHelper.duplicateSection.mock.resetCalls();
    const { result, save } = await run(makeAu("c1"), body());
    assert.equal(((result as Page).id), "pg9");
    assert.deepEqual(save.mock.calls[0].arguments[0], { churchId: "c1", siteId: "", title: "Home", url: "/home", layout: "headerFooter" });
    const section = TreeHelper.duplicateSection.mock.calls[0].arguments[0];
    assertObjectContains(section, { churchId: "c1", pageId: "pg9", sort: 1 });
    assert.equal(section.id, undefined);
    assertObjectContains(section.elements[0], { churchId: "c1", elementType: "row", sort: 1 });
    assert.equal(section.elements[0].id, undefined);
    assertObjectContains(section.elements[0].elements[0], { churchId: "c1", elementType: "column" });
  });

  it("rejects invalid answersJSON before saving anything", async () => {
    const b = body();
    b.sections[0].elements[0].answersJSON = "{nope";
    const { result, save } = await run(makeAu("c1"), b);
    assert.equal(((result as JsonResult).status), 400);
    assert.equal(save.mock.callCount(), 0);
  });
});

describe("PageController2.loadPublic hidePublicSite", () => {
  function makePublicController(settings: Setting[]) {
    const repos = {
      page: { loadAll: mock.fn(async () => [{ url: "/", title: "Home", visibility: "everyone" }, { url: "/about", title: "About" }]) },
      setting: { loadByKeyNames: mock.fn(async () => settings) }
    };
    const controller = new PageController2();
    Object.assign(controller, {
      repos,
      actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action()
    });
    return { controller, repos };
  }
  const loadPublic = (controller: PageController2Type) => controller.loadPublic("c1", { query: {} } as express.Request, {} as express.Response);

  it("lists public pages when the setting is absent", async () => {
    const { controller } = makePublicController([]);
    assert.equal(((await loadPublic(controller)) as unknown[]).length, 2);
  });

  it("lists public pages when the setting is false", async () => {
    const { controller } = makePublicController([{ keyName: "hidePublicSite", value: "false" }]);
    assert.equal(((await loadPublic(controller)) as unknown[]).length, 2);
  });

  it("returns no pages when the public website is disabled", async () => {
    const { controller, repos } = makePublicController([{ keyName: "hidePublicSite", value: "true" }]);
    assert.deepEqual((await loadPublic(controller)), []);
    assertCalledWith(repos.setting.loadByKeyNames, "c1", ["hidePublicSite"]);
    assert.equal(repos.page.loadAll.mock.callCount(), 0);
  });
});

describe("PageController2.save duplicate url", () => {
  function makeSaveController(existing: Page | null) {
    const repos = {
      page: {
        loadByUrl: mock.fn(async () => existing),
        save: mock.fn(async (p: Page) => {
          if (existing && existing.id !== p.id) throw Object.assign(new Error("Duplicate entry for key 'pages.uq_churchId_url'"), { code: "ER_DUP_ENTRY" });
          return { ...p, id: p.id || "new1" };
        })
      }
    };
    const controller = new PageController2();
    Object.assign(controller, {
      repos,
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestAu) => unknown) => action(makeAu("c1"))
    });
    return { controller, repos };
  }

  it("returns 409 when another page on the site already uses the url", async () => {
    const { controller, repos } = makeSaveController({ id: "pg1", url: "/about-us", siteId: "" });
    const result = await controller.save({ body: [{ url: "/about-us", title: "About" }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "A page with this url already exists" }, status: 409 });
    assert.equal(repos.page.save.mock.callCount(), 0);
  });

  it("saves a page that keeps its own url", async () => {
    const { controller, repos } = makeSaveController({ id: "pg1", url: "/about-us", siteId: "" });
    const result = await controller.save({ body: [{ id: "pg1", url: "/about-us", title: "About us" }] } as express.Request, {} as express.Response);
    assert.equal(repos.page.save.mock.callCount(), 1);
    assert.equal(((result as Page[])[0].id), "pg1");
  });

  it("returns 409 instead of 500 when the database rejects a url used on another site", async () => {
    const { controller, repos } = makeSaveController(null);
    repos.page.save.mock.mockImplementationOnce(async () => { throw Object.assign(new Error("Duplicate entry 'c1-/' for key 'pages.uq_churchId_url'"), { code: "ER_DUP_ENTRY", errno: 1062 }); });
    const result = await controller.save({ body: [{ url: "/", title: "Home", siteId: "site2" }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "A page with this url already exists" }, status: 409 });
  });

  it("still throws other save errors", async () => {
    const { controller, repos } = makeSaveController(null);
    repos.page.save.mock.mockImplementationOnce(async () => { throw new Error("connection lost"); });
    await assert.rejects(controller.save({ body: [{ url: "/x", title: "X" }] } as express.Request, {} as express.Response), /connection lost/);
  });

  it("saves a page with a new url", async () => {
    const { controller, repos } = makeSaveController(null);
    const result = await controller.save({ body: [{ url: "/new", title: "New" }] } as express.Request, {} as express.Response);
    assertCalledWith(repos.page.loadByUrl, "c1", "/new", "");
    assert.equal(((result as Page[])[0].id), "new1");
  });
});
