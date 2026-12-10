import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { SermonController as SermonControllerType } from "../SermonController.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { YouTubeHelper: {}, VimeoHelper: {}, OpenAiHelper: {}, Environment: {} } });
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: {}, EnvironmentBase: undefined } });
mock.module("../../helpers/PersonFileStorage.js", { exports: { PersonFileStorage: {} } });
mock.module("../../helpers/AnonymousRateLimiter.js", { exports: { AnonymousRateLimiter: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { streamingServices: { edit: "streamingEdit" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });

const { SermonController } = await import("../SermonController.js");

const res = {} as express.Response;
const sermons = [{ id: "s1" }, { id: "s2" }];

function setup() {
  const repos = { sermon: { loadAll: mock.fn(async (_churchId: string, _limit?: number, _offset?: number) => sermons) } };
  const au = { churchId: "c1", checkAccess: () => true };
  const controller = new SermonController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

async function list(query: Record<string, string>) {
  const { controller, repos } = setup();
  const result = await (controller as SermonControllerType).loadAll({ query } as unknown as express.Request, res);
  return { result, args: repos.sermon.loadAll.mock.calls[0].arguments };
}

describe("SermonController GET / paging", () => {
  it("returns the whole list when no limit is given", async () => {
    const { result, args } = await list({});
    assert.deepEqual(args, ["c1", undefined, 0]);
    assert.equal(result, sermons);
  });

  it("passes limit and offset through", async () => {
    assert.deepEqual((await list({ limit: "2", offset: "2" })).args, ["c1", 2, 2]);
  });

  it("caps limit at 500", async () => {
    assert.deepEqual((await list({ limit: "9999" })).args, ["c1", 500, 0]);
  });

  it("ignores a limit that is not a positive integer", async () => {
    for (const limit of ["abc", "0", "-5"]) assert.deepEqual((await list({ limit })).args, ["c1", undefined, 0]);
  });

  it("treats a negative or bad offset as 0", async () => {
    assert.deepEqual((await list({ limit: "10", offset: "-1" })).args, ["c1", 10, 0]);
    assert.deepEqual((await list({ limit: "10", offset: "x" })).args, ["c1", 10, 0]);
  });
});
