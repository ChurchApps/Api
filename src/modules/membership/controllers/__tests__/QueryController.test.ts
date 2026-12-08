import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Person } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const initialize = mock.fn((..._args: unknown[]): void => undefined);
const buildPrompt = mock.fn(async (text: string) => `prompt:${text}`);
const getCompletion = mock.fn(async (..._args: unknown[]) => [{ field: "firstName", value: "Ada", operator: "equals" }]);
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { people: { view: "peopleView", edit: "peopleEdit" } },
    OpenAiHelper: { initialize: (...a: unknown[]) => initialize(...a), buildPrompt: (...a: [string]) => buildPrompt(...a), getCompletion: (...a: unknown[]) => getCompletion(...a) },
    PersonHelper: {}
  }
});
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAllOperator: (arr: unknown[]) => arr } } });

const { QueryController } = await import("../QueryController.js");

type JsonResult = { obj: unknown; status: number };
type QueryControllerOpts = { people?: Person[]; churchId?: string; access?: string[] };

const res = {} as express.Response;
const queryRequest = (body: Record<string, string>) => ({ body }) as express.Request<{}, {}, Record<string, string>>;

function queryController(opts: QueryControllerOpts = {}) {
  const people = opts.people ?? [{ id: "p1", firstName: "Ada", churchId: "c1" }];
  const repos = {
    person: {
      loadAll: mock.fn(async () => people),
      convertAllToModelWithPermissions: (_c: string, arr: Person[]) => arr
    }
  };
  const au = { churchId: opts.churchId ?? "c1", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new QueryController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

beforeEach(() => {
  initialize.mock.resetCalls();
  buildPrompt.mock.resetCalls();
  getCompletion.mock.resetCalls();
});

describe("QueryController.queryMembers authorization", () => {
  it("rejects a JWT without people.view (401, no loadAll)", async () => {
    const { controller, repos } = queryController({ access: [] });
    const result = (await controller.queryMembers(queryRequest({ text: "all members", siteUrl: "https://evil.example", churchId: "other" }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadAll.mock.callCount(), 0);
    assert.equal(getCompletion.mock.callCount(), 0);
  });

  it("allows a caller with people.view and loads people for the JWT church", async () => {
    const { controller, repos } = queryController({ access: ["peopleView"], churchId: "c1" });
    const result = await controller.queryMembers(queryRequest({ text: "first name Ada", siteUrl: "https://evil.example", churchId: "other" }), res);
    assertCalledWith(repos.person.loadAll, "c1");
    assert.equal(getCompletion.mock.callCount(), 1);
    assert.equal(getCompletion.mock.calls[0].arguments.length, 1);
    assert.deepEqual(result, [{ id: "p1", firstName: "Ada", churchId: "c1" }]);
  });
});
