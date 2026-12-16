import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Sermon } from "../../models/index.js";
import type { SermonController as SermonControllerType } from "../SermonController.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { YouTubeHelper: {}, VimeoHelper: {}, OpenAiHelper: {}, Environment: {} } });
// EnvironmentBase: the Jest factory left it undefined; ESM needs the name to exist.
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: {}, EnvironmentBase: undefined } });
mock.module("../../helpers/PersonFileStorage.js", { exports: { PersonFileStorage: {} } });
mock.module("../../helpers/AnonymousRateLimiter.js", { exports: { AnonymousRateLimiter: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { streamingServices: { edit: "streamingEdit" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });

const { SermonController } = await import("../SermonController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const save = async (controller: SermonControllerType, body: unknown) => (await controller.save({ body } as express.Request, res)) as JsonResult;

function setup() {
  const repos = { sermon: { save: mock.fn(async (s: Sermon) => ({ ...s, id: s.id || "s1" })) } };
  const au = { churchId: "c1", checkAccess: () => true };
  const controller = new SermonController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("SermonController POST / body shape", () => {
  it("accepts a single sermon object", async () => {
    const { controller, repos } = setup();
    const result = await save(controller, { churchId: "c1", title: "Week 1" });
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, [{ id: "s1", churchId: "c1", title: "Week 1" }]);
    assert.equal(repos.sermon.save.mock.callCount(), 1);
  });

  it("still accepts an array", async () => {
    const { controller } = setup();
    const result = await save(controller, [{ churchId: "c1", title: "A" }, { churchId: "c1", title: "B", id: "s2" }]);
    assert.equal((result.obj as unknown[]).length, 2);
  });

  it("answers 400 for an empty body", async () => {
    const { controller, repos } = setup();
    const result = await save(controller, undefined);
    assert.equal(result.status, 400);
    assert.equal(repos.sermon.save.mock.callCount(), 0);
  });
});

it("requires a church for sermon reads before accessing tenant tables", async () => {
  const controller = new SermonController();
  Object.assign(controller, {
    actionWrapper: (_req: unknown, _res: unknown, run: (u: {churchId: string}) => unknown) => run({ churchId: "0" }),
    actionWrapperAnon: (_req: unknown, _res: unknown, run: () => unknown) => run()
  });
  const req = { query: {} } as express.Request<{}, {}, null>;
  assert.equal((await controller.get("id", req, res) as JsonResult).status, 403);
  assert.equal((await controller.getPosts(req, res) as JsonResult).status, 403);
  assert.equal((await controller.loadAll({} as express.Request, res) as JsonResult).status, 403);
  assert.equal((await controller.loadPublicAll("0", req, res) as JsonResult).status, 404);
});
