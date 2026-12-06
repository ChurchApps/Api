import "reflect-metadata";
import express from "express";
jest.mock("../ContentBaseController", () => ({ ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: { content: { edit: "contentEdit" } } }));
jest.mock("../../helpers/StorageResolver", () => ({ StorageResolver: { forFile: jest.fn(), keyFromUrl: jest.fn((u: string) => (u || "").split("?")[0]) } }));

import { ArrangementController } from "../ArrangementController.js";
import { StorageResolver } from "../../helpers/StorageResolver.js";
import { Arrangement, File } from "../../models/index.js";

type JsonResult = { obj: unknown; status: number };
interface Opts { files?: File[]; existing?: Arrangement; remaining?: Arrangement[]; freeShowIds?: string[]; checkAccess?: boolean }

const req = {} as express.Request;
const res = {} as express.Response;

function makeController(opts: Opts = {}) {
  const files = opts.files ?? [];
  const remove = jest.fn(async (_key: string): Promise<void> => undefined);
  const repos = {
    arrangement: {
      load: jest.fn(async () => opts.existing ?? null),
      delete: jest.fn(async (): Promise<void> => undefined),
      loadBySongId: jest.fn(async () => opts.remaining ?? [{ id: "other" }]),
      loadAll: jest.fn(async () => (opts.freeShowIds ?? []).map((freeShowId: string) => ({ id: "a-" + freeShowId, lyrics: "long lyrics", freeShowId }))),
      loadFreeShowIds: jest.fn(async () => opts.freeShowIds ?? []),
      loadAllSummary: jest.fn(async () => [{ id: "a1", songId: "s1", songDetailId: "sd1", name: "Default" }])
    },
    arrangementKey: { deleteForArrangement: jest.fn(async (): Promise<void> => undefined) },
    file: {
      loadForContent: jest.fn(async () => files),
      deleteForContent: jest.fn(async (): Promise<void> => undefined)
    },
    song: { delete: jest.fn(async (): Promise<void> => undefined) },
    storageProvider: {}
  };
  const au = { churchId: "c1", checkAccess: () => opts.checkAccess ?? true };
  const controller = new ArrangementController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  (StorageResolver.forFile as jest.Mock).mockResolvedValue({ provider: { remove } });
  return { controller, repos, remove };
}

describe("ArrangementController.delete", () => {
  beforeEach(() => {
    (StorageResolver.forFile as jest.Mock).mockReset();
    (StorageResolver.keyFromUrl as jest.Mock).mockClear();
  });

  it("rejects without content-edit permission", async () => {
    const { controller, repos } = makeController({ checkAccess: false });
    const result = (await controller.delete("a1", req, res)) as JsonResult;
    expect(result.status).toBe(401);
    expect(repos.arrangement.delete).not.toHaveBeenCalled();
  });

  it("removes arrangement audio from storage and deletes the file rows", async () => {
    const files = [
      { id: "f1", externalId: "ext-1", contentPath: "https://cdn.test/f1.mp3" },
      { id: "f2", contentPath: "https://cdn.test/f2.mp3?dt=1" }
    ];
    const { controller, repos, remove } = makeController({ existing: { id: "a1", songId: "s1" }, files });
    await controller.delete("a1", req, res);
    expect(repos.arrangementKey.deleteForArrangement).toHaveBeenCalledWith("c1", "a1");
    expect(repos.file.loadForContent).toHaveBeenCalledWith("c1", "arrangement", "a1");
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith("ext-1");
    expect(StorageResolver.keyFromUrl).toHaveBeenCalledWith("https://cdn.test/f2.mp3?dt=1");
    expect(repos.file.deleteForContent).toHaveBeenCalledWith("c1", "arrangement", "a1");
    expect(repos.song.delete).not.toHaveBeenCalled();
  });

  it("skips file cleanup when the arrangement has no files", async () => {
    const { controller, repos, remove } = makeController({ existing: { id: "a1", songId: "s1" }, files: [] });
    await controller.delete("a1", req, res);
    expect(remove).not.toHaveBeenCalled();
    expect(repos.file.deleteForContent).not.toHaveBeenCalled();
  });
});

describe("ArrangementController.getMissingFreeShowArrangements", () => {
  const post = async (controller: ArrangementController, freeShowIds: unknown) => (await controller.getMissingFreeShowArrangements({ body: { freeShowIds } } as express.Request, res)) as JsonResult;

  it("returns the requested ids the church does not have, in request order with duplicates kept", async () => {
    const { controller } = makeController({ freeShowIds: ["b", "d"] });
    const result = await post(controller, ["c", "b", "a", "c", "d"]);
    // A bare array passes through json() with no status.
    expect(result.obj).toEqual(["c", "a", "c"]);
  });

  it("reads only the freeShow ids, once, and never loads every arrangement with its lyrics", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    await post(controller, ["a", "b"]);
    expect(repos.arrangement.loadFreeShowIds).toHaveBeenCalledTimes(1);
    expect(repos.arrangement.loadFreeShowIds).toHaveBeenCalledWith("c1");
    expect(repos.arrangement.loadAll).not.toHaveBeenCalled();
  });

  it("still answers 401 without content edit and 400 for a bad body", async () => {
    const denied = makeController({ checkAccess: false });
    expect((await post(denied.controller, ["a"])).status).toBe(401);
    expect(denied.repos.arrangement.loadFreeShowIds).not.toHaveBeenCalled();
    const { controller } = makeController();
    expect((await post(controller, "a")).status).toBe(400);
  });
});

describe("ArrangementController.getAll", () => {
  // Prod 2026-12-04: GET /content/arrangements for a large song library returned every arrangement's lyrics,
  // over Lambda's 6MB response cap (RequestEntityTooLarge), so B1Admin's song library export failed outright.
  it("returns arrangements without lyrics when summary=1", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    const result = (await controller.getAll({ query: { summary: "1" } } as unknown as express.Request, res)) as Arrangement[];
    expect(repos.arrangement.loadAll).not.toHaveBeenCalled();
    expect(repos.arrangement.loadAllSummary).toHaveBeenCalledWith("c1");
    expect(result.every((a) => a.lyrics === undefined)).toBe(true);
  });

  it("still returns full arrangements without the flag", async () => {
    const { controller, repos } = makeController({ freeShowIds: ["b"] });
    await controller.getAll({ query: {} } as unknown as express.Request, res);
    expect(repos.arrangement.loadAll).toHaveBeenCalledWith("c1");
  });
});
