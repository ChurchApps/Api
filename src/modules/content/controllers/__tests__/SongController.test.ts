import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Arrangement, File, Song } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const StorageResolver = { forFile: mock.fn(async (..._a: unknown[]): Promise<unknown> => undefined), keyFromUrl: mock.fn((u: string) => (u || "").split("?")[0]) };
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../../helpers/SongHelper.js", { exports: { SongHelper: { importSongs: mock.fn() } } });
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver } });

const { SongController } = await import("../SongController.js");

type JsonResult = { obj: { error?: string }; status: number };
const req = (body?: unknown) => ({ body } as express.Request);
const res = {} as express.Response;

function setup() {
  const repos = { song: { save: mock.fn(async (s: Song) => ({ ...s, id: "s1" })) } };
  const au = { churchId: "c1", checkAccess: () => true };
  const controller = new SongController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("SongController POST / body shape (#1196)", () => {
  it("accepts a single song object", async () => {
    const { controller } = setup();
    const result = await controller.post(req({ songDetailId: "sd1", name: "Amazing Grace" }), res);
    assert.deepEqual(result, [{ id: "s1", churchId: "c1", songDetailId: "sd1", name: "Amazing Grace" }]);
  });

  it("still accepts an array", async () => {
    const { controller } = setup();
    const result = await controller.post(req([{ songDetailId: "sd1", name: "A" }, { songDetailId: "sd2", name: "B" }]), res);
    assert.equal((result as unknown[]).length, 2);
  });

  it("returns 400 pointing at /content/songs/import for a new song with no songDetailId", async () => {
    const { controller, repos } = setup();
    const result = (await controller.post(req({ title: "Amazing Grace", author: "John Newton", ccliNumber: "22025" }), res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.ok(result.obj.error.includes("/content/songs/import"));
    assert.equal(repos.song.save.mock.callCount(), 0);
  });
});

describe("SongController.delete cascades to arrangements (FreeShow#3999)", () => {
  function deleteSetup(opts: { arrangements?: Arrangement[]; files?: Record<string, File[]>; checkAccess?: boolean } = {}) {
    const remove = mock.fn(async (_key: string): Promise<void> => undefined);
    const repos = {
      song: { delete: mock.fn(async (): Promise<void> => undefined) },
      arrangement: {
        loadBySongId: mock.fn(async () => opts.arrangements ?? []),
        delete: mock.fn(async (): Promise<void> => undefined)
      },
      arrangementKey: { deleteForArrangement: mock.fn(async (): Promise<void> => undefined) },
      file: {
        loadForContent: mock.fn(async (_c: string, _t: string, id: string) => (opts.files ?? {})[id] ?? []),
        deleteForContent: mock.fn(async (): Promise<void> => undefined)
      },
      storageProvider: {}
    };
    const au = { churchId: "c1", checkAccess: () => opts.checkAccess ?? true };
    const controller = new SongController();
    Object.assign(controller, {
      repos,
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    StorageResolver.forFile.mock.mockImplementation(async () => ({ provider: { remove } }));
    return { controller, repos, remove };
  }

  it("deletes every arrangement, its keys and files, then the song", async () => {
    const { controller, repos, remove } = deleteSetup({
      arrangements: [{ id: "a1", songId: "s1", freeShowId: "fs1" }, { id: "a2", songId: "s1" }],
      files: { a2: [{ id: "f1", externalId: "ext-1" }] }
    });
    await controller.delete("s1", req(), res);
    assertCalledWith(repos.arrangement.loadBySongId, "c1", "s1");
    assertCalledWith(repos.arrangement.delete, "c1", "a1");
    assertCalledWith(repos.arrangement.delete, "c1", "a2");
    assertCalledWith(repos.arrangementKey.deleteForArrangement, "c1", "a1");
    assertCalledWith(repos.arrangementKey.deleteForArrangement, "c1", "a2");
    assertCalledWith(remove, "ext-1");
    assert.equal(repos.file.deleteForContent.mock.callCount(), 1);
    assertCalledWith(repos.file.deleteForContent, "c1", "arrangement", "a2");
    assertCalledWith(repos.song.delete, "c1", "s1");
  });

  it("still deletes a song with no arrangements", async () => {
    const { controller, repos } = deleteSetup();
    await controller.delete("s1", req(), res);
    assert.equal(repos.arrangement.delete.mock.callCount(), 0);
    assertCalledWith(repos.song.delete, "c1", "s1");
  });

  it("rejects without content-edit permission", async () => {
    const { controller, repos } = deleteSetup({ checkAccess: false, arrangements: [{ id: "a1" }] });
    const result = (await controller.delete("s1", req(), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.arrangement.delete.mock.callCount(), 0);
    assert.equal(repos.song.delete.mock.callCount(), 0);
  });
});

describe("SongController.search without q", () => {
  // Prod 2026-12-09: GET /content/songs/search with no q answered 500 (undefined.replace in SongRepo.search).
  it("answers 400 and does not query", async () => {
    const { controller } = setup();
    const search = mock.fn(async () => []);
    Object.assign(controller, { repos: { song: { search } } });
    const result = (await controller.search({ query: {} } as unknown as express.Request<{}, {}, null>, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(search.mock.callCount(), 0);
  });

  it("still searches with q", async () => {
    const { controller } = setup();
    const search = mock.fn(async () => [{ id: "sd1" }]);
    Object.assign(controller, { repos: { song: { search } } });
    await controller.search({ query: { q: "grace" } } as unknown as express.Request<{}, {}, null>, res);
    assertCalledWith(search, "c1", "grace", undefined);
  });
});
