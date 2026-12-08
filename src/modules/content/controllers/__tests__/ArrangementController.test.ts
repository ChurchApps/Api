import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Arrangement, File } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const StorageResolver = {
  forFile: mock.fn(),
  keyFromUrl: mock.fn((u: string) => (u || "").split("?")[0])
};
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver } });

const { ArrangementController } = await import("../ArrangementController.js");
type ArrangementController = InstanceType<typeof ArrangementController>;

type JsonResult = { obj: unknown; status: number };
interface Opts { files?: File[]; existing?: Arrangement; remaining?: Arrangement[]; freeShowIds?: string[]; checkAccess?: boolean }

const req = {} as express.Request;
const res = {} as express.Response;

function makeController(opts: Opts = {}) {
  const files = opts.files ?? [];
  const remove = mock.fn(async (_key: string): Promise<void> => undefined);
  const repos = {
    arrangement: {
      load: mock.fn(async () => opts.existing ?? null),
      delete: mock.fn(async (): Promise<void> => undefined),
      loadBySongId: mock.fn(async () => opts.remaining ?? [{ id: "other" }]),
      loadAll: mock.fn(async () => (opts.freeShowIds ?? []).map((freeShowId: string) => ({ id: "a-" + freeShowId, lyrics: "long lyrics", freeShowId }))),
      loadFreeShowIds: mock.fn(async () => opts.freeShowIds ?? []),
      loadAllSummary: mock.fn(async () => [{ id: "a1", songId: "s1", songDetailId: "sd1", name: "Default" }])
    },
    arrangementKey: { deleteForArrangement: mock.fn(async (): Promise<void> => undefined) },
    file: {
      loadForContent: mock.fn(async () => files),
      deleteForContent: mock.fn(async (): Promise<void> => undefined)
    },
    song: { delete: mock.fn(async (): Promise<void> => undefined) },
    storageProvider: {}
  };
  const au = { churchId: "c1", checkAccess: () => opts.checkAccess ?? true };
  const controller = new ArrangementController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  StorageResolver.forFile.mock.mockImplementation(async () => ({ provider: { remove } }));
  return { controller, repos, remove };
}

describe("ArrangementController.delete", () => {
  beforeEach(() => {
    StorageResolver.forFile = mock.fn();
    StorageResolver.keyFromUrl.mock.resetCalls();
  });

  it("rejects without content-edit permission", async () => {
    const { controller, repos } = makeController({ checkAccess: false });
    const result = (await controller.delete("a1", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.arrangement.delete.mock.callCount(), 0);
  });

  it("removes arrangement audio from storage and deletes the file rows", async () => {
    const files = [
      { id: "f1", externalId: "ext-1", contentPath: "https://cdn.test/f1.mp3" },
      { id: "f2", contentPath: "https://cdn.test/f2.mp3?dt=1" }
    ];
    const { controller, repos, remove } = makeController({ existing: { id: "a1", songId: "s1" }, files });
    await controller.delete("a1", req, res);
    assertCalledWith(repos.arrangementKey.deleteForArrangement, "c1", "a1");
    assertCalledWith(repos.file.loadForContent, "c1", "arrangement", "a1");
    assert.equal(remove.mock.callCount(), 2);
    assertCalledWith(remove, "ext-1");
    assertCalledWith(StorageResolver.keyFromUrl, "https://cdn.test/f2.mp3?dt=1");
    assertCalledWith(repos.file.deleteForContent, "c1", "arrangement", "a1");
    assert.equal(repos.song.delete.mock.callCount(), 0);
  });

  it("skips file cleanup when the arrangement has no files", async () => {
    const { controller, repos, remove } = makeController({ existing: { id: "a1", songId: "s1" }, files: [] });
    await controller.delete("a1", req, res);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(repos.file.deleteForContent.mock.callCount(), 0);
  });
});

describe("ArrangementController.getMissingFreeShowArrangements", () => {
  const post = async (controller: ArrangementController, freeShowIds: unknown) => (await controller.getMissingFreeShowArrangements({ body: { freeShowIds } } as express.Request, res)) as JsonResult;

  it("returns the requested ids the church does not have, in request order with duplicates kept", async () => {
    const { controller } = makeController({ freeShowIds: ["b", "d"] });
    const result = await post(controller, ["c", "b", "a", "c", "d"]);
    // A bare array passes through json() with no status.
    assert.deepEqual(result.obj, ["c", "a", "c"]);
  });

  it("reads only the freeShow ids, once, and never loads every arrangement with its lyrics", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    await post(controller, ["a", "b"]);
    assert.equal(repos.arrangement.loadFreeShowIds.mock.callCount(), 1);
    assertCalledWith(repos.arrangement.loadFreeShowIds, "c1");
    assert.equal(repos.arrangement.loadAll.mock.callCount(), 0);
  });

  it("still answers 401 without content edit and 400 for a bad body", async () => {
    const denied = makeController({ checkAccess: false });
    assert.equal((await post(denied.controller, ["a"])).status, 401);
    assert.equal(denied.repos.arrangement.loadFreeShowIds.mock.callCount(), 0);
    const { controller } = makeController();
    assert.equal((await post(controller, "a")).status, 400);
  });
});

describe("ArrangementController.getAll", () => {
  // Prod 2026-12-04: GET /content/arrangements for a large song library returned every arrangement's lyrics,
  // over Lambda's 6MB response cap (RequestEntityTooLarge), so B1Admin's song library export failed outright.
  it("returns arrangements without lyrics when summary=1", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    const result = (await controller.getAll({ query: { summary: "1" } } as unknown as express.Request, res)) as Arrangement[];
    assert.equal(repos.arrangement.loadAll.mock.callCount(), 0);
    assertCalledWith(repos.arrangement.loadAllSummary, "c1");
    assert.equal(result.every((a) => a.lyrics === undefined), true);
  });

  it("still returns full arrangements without the flag", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    await controller.getAll({ query: {} } as unknown as express.Request, res);
    assertCalledWith(repos.arrangement.loadAll, "c1");
  });
});
