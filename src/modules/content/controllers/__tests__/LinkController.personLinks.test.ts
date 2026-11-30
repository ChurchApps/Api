import "reflect-metadata";
import express from "express";
jest.mock("../ContentBaseController", () => ({ ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } }));

import { LinkController } from "../LinkController.js";

// The links table compares category case-, accent- and trailing-space-insensitively, so a spelling
// of "personLink" other than the exact one still matches the staff-only rows.
const personRow = { id: "l1", churchId: "c1", category: "personLink", linkData: "p1", text: "Background check", url: "https://x.example/doc" };

function makeController(canView = false) {
  const loadByCategory = jest.fn(async () => [personRow]);
  const loadByCategoryAndData = jest.fn(async () => [personRow]);
  const repos = { link: { loadByCategory, loadByCategoryAndData, loadAll: jest.fn(async () => []), convertAllToModel: (_c: string, d: unknown) => d } };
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
  it.each(["PersonLink", "personlink ", "PERSONLINK", "p\u00e9rsonLink"])("never returns person links to anonymous callers for category %j", async (category) => {
    const { controller } = makeController();
    const result = (await controller.loadAnon("c1", req(category), res)) as { id: string }[];
    expect(result).toEqual([]);
  });

  it("never returns person links through the filtered read", async () => {
    const { controller } = makeController();
    const result = (await controller.loadFiltered("c1", req("PersonLink"), res)) as { id: string }[];
    expect(result).toEqual([]);
  });

  it("treats another spelling of the category as person links on the member read", async () => {
    const { controller, loadByCategory } = makeController(false);
    const result = (await controller.loadAll(req("PersonLink"), res)) as { status?: number };
    expect(result.status).toBe(401);
    expect(loadByCategory).not.toHaveBeenCalled();
  });
});
