import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } } });

const { LinkController } = await import("../LinkController.js");

// The links table compares category case-, accent- and trailing-space-insensitively, so a spelling
// of "personLink" other than the exact one still matches the staff-only rows.
const personRow = { id: "l1", churchId: "c1", category: "personLink", linkData: "p1", text: "Background check", url: "https://x.example/doc" };

function makeController(canView = false) {
  const loadByCategory = mock.fn(async () => [personRow]);
  const loadByCategoryAndData = mock.fn(async () => [personRow]);
  const repos = { link: { loadByCategory, loadByCategoryAndData, loadAll: mock.fn(async () => []), convertAllToModel: (_c: string, d: unknown) => d } };
  const au = { churchId: "c1", personId: "m1", membershipStatus: "member", checkAccess: () => canView };
  const controller = new LinkController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return { controller, loadByCategory, loadByCategoryAndData };
}

const req = (category: string) => ({ query: { category } }) as unknown as express.Request;
const res = {} as express.Response;

describe("LinkController person links", () => {
  for (const category of ["PersonLink", "personlink ", "PERSONLINK", "p\u00e9rsonLink"]) {
    it(`never returns person links to anonymous callers for category ${JSON.stringify(category)}`, async () => {
      const { controller } = makeController();
      const result = (await controller.loadAnon("c1", req(category), res)) as { id: string }[];
      assert.deepEqual(result, []);
    });
  }

  it("never returns person links through the filtered read", async () => {
    const { controller } = makeController();
    const result = (await controller.loadFiltered("c1", req("PersonLink"), res)) as { id: string }[];
    assert.deepEqual(result, []);
  });

  it("treats another spelling of the category as person links on the member read", async () => {
    const { controller, loadByCategory } = makeController(false);
    const result = (await controller.loadAll(req("PersonLink"), res)) as { status?: number };
    assert.equal(result.status, 401);
    assert.equal(loadByCategory.mock.callCount(), 0);
  });
});
