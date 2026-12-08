import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Sermon } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const getVideosFromChannel = mock.fn(async (_churchId: string, _channelId: string): Promise<Sermon[]> => []);
mock.module("../../helpers/index.js", {
  exports: {
    YouTubeHelper: { getVideosFromChannel: (...a: [string, string]) => getVideosFromChannel(...a) },
    VimeoHelper: { getVideosFromChannel: (...a: [string, string]) => getVideosFromChannel(...a) },
    OpenAiHelper: {},
    Environment: {}
  }
});
// EnvironmentBase: the Jest factory left it undefined; ESM needs the name to exist.
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: {}, EnvironmentBase: undefined } });
mock.module("../../helpers/PersonFileStorage.js", { exports: { PersonFileStorage: {} } });
mock.module("../../helpers/AnonymousRateLimiter.js", { exports: { AnonymousRateLimiter: { consume: mock.fn(async () => true), ipBucket: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { streamingServices: { edit: "streamingEdit" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });

const { SermonController } = await import("../SermonController.js");

type JsonResult = { obj: unknown; status: number };
type TestUser = { churchId: string; checkAccess: (p: string) => boolean };
const req = {} as express.Request;
const res = {} as express.Response;

function makeController(access: string[]) {
  const controller = new SermonController();
  Object.assign(controller, {
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestUser) => unknown) => action({ churchId: "c1", checkAccess: (p: string) => access.includes(p) }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("SermonController channel import", () => {
  beforeEach(() => getVideosFromChannel.mock.resetCalls());

  it("requires streamingServices.edit", async () => {
    const yt = (await makeController([]).youtubeImport("UC1", req, res)) as JsonResult;
    const vm = (await makeController([]).vimeoImport("chan", req, res)) as JsonResult;
    assert.equal(yt.status, 401);
    assert.equal(vm.status, 401);
    assert.equal(getVideosFromChannel.mock.callCount(), 0);
  });

  it("imports for staff with streamingServices.edit", async () => {
    await makeController(["streamingEdit"]).youtubeImport("UC1", req, res);
    assertCalledWith(getVideosFromChannel, "c1", "UC1");
  });
});
