import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });

import type { Arrangement, ArrangementKey } from "../../models/index.js";

const { ArrangementKeyController } = await import("../ArrangementKeyController.js");

const req = {} as express.Request;
const res = {} as express.Response;

function makeController(opts: { key?: ArrangementKey; arrangement?: Arrangement } = {}) {
  const repos = {
    arrangementKey: { load: mock.fn(async () => opts.key ?? null) },
    arrangement: { load: mock.fn(async () => opts.arrangement ?? null) },
    song: { load: mock.fn(async () => ({ id: "s1" })) },
    songDetail: { loadGlobal: mock.fn(async () => ({ id: "sd1" })) }
  };
  const controller = new ArrangementKeyController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("ArrangementKeyController.getForPresenter", () => {
  it("returns 404 when the arrangement key does not exist", async () => {
    const { controller, repos } = makeController();
    const result = await controller.getForPresenter("c1", "missing", req, res);
    assert.deepEqual(result, { obj: {}, status: 404 });
    assert.equal(repos.arrangement.load.mock.callCount(), 0);
  });

  it("returns 404 when the key's arrangement was deleted", async () => {
    const { controller, repos } = makeController({ key: { id: "k1", arrangementId: "a1" } });
    const result = await controller.getForPresenter("c1", "k1", req, res);
    assert.deepEqual(result, { obj: {}, status: 404 });
    assert.equal(repos.song.load.mock.callCount(), 0);
  });

  it("returns the key with its arrangement, song and song detail", async () => {
    const { controller } = makeController({ key: { id: "k1", arrangementId: "a1" }, arrangement: { id: "a1", songId: "s1", songDetailId: "sd1" } });
    const result = await controller.getForPresenter("c1", "k1", req, res);
    assert.deepEqual(result, { arrangementKey: { id: "k1", arrangementId: "a1" }, arrangement: { id: "a1", songId: "s1", songDetailId: "sd1" }, song: { id: "s1" }, songDetail: { id: "sd1" } });
  });
});
