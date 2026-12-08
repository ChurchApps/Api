import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { SongDetail, SongDetailLink } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" }, server: { admin: "serverAdmin" } } } });
mock.module("../../helpers/MusicBrainzHelper.js", { exports: { MusicBrainzHelper: { appendDetailsById: mock.fn(), appendDetails: mock.fn() } } });
mock.module("../../helpers/PraiseChartsHelper.js", { exports: { PraiseChartsHelper: { load: mock.fn() } } });

const { SongDetailsController } = await import("../SongDetailsController.js");
const { SongDetailLinkController } = await import("../SongDetailLinkController.js");

type JsonResult = { obj: unknown; status: number };
const req = (body?: unknown) => ({ body } as express.Request);
const res = {} as express.Response;
const statusOf = (result: unknown) => (result as JsonResult).status;

function setup<T extends InstanceType<typeof SongDetailsController> | InstanceType<typeof SongDetailLinkController>>(Ctrl: new () => T, opts: { exclusive?: boolean; serverAdmin?: boolean; noEdit?: boolean } = {}) {
  const repos = {
    songDetail: {
      isExclusiveTo: mock.fn(async () => opts.exclusive ?? false),
      loadGlobal: mock.fn(async () => ({ id: "sd1", praiseChartsId: "pc-real" })),
      save: mock.fn(async (sd: SongDetail) => sd)
    },
    songDetailLink: {
      load: mock.fn(async () => ({ id: "l1", songDetailId: "sd1", service: "Spotify" })),
      save: mock.fn(async (l: SongDetailLink) => l),
      delete: mock.fn(),
      loadForChurchByService: mock.fn(async () => [{ id: "l1", songDetailId: "sd1", service: "CCLI", serviceKey: "22025" }])
    }
  };
  const au = { churchId: "c1", checkAccess: (p: string) => (p === "contentEdit" && !opts.noEdit) || (p === "serverAdmin" && !!opts.serverAdmin) };
  const controller = new Ctrl();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("SongDetailsController.save (global rows)", () => {
  it("refuses to update a song detail shared with other churches", async () => {
    const { controller, repos } = setup(SongDetailsController);
    const result = await controller.save(req([{ id: "sd1", title: "Hacked" }]), res);
    assert.equal((statusOf(result)), 403);
    assert.equal(repos.songDetail.save.mock.callCount(), 0);
  });

  it("updates an exclusive row but keeps its praiseChartsId", async () => {
    const { controller, repos } = setup(SongDetailsController, { exclusive: true });
    await controller.save(req([{ id: "sd1", title: "Mine", praiseChartsId: "pc-popular" }]), res);
    assertCalledWithMatching(repos.songDetail.save, { title: "Mine", praiseChartsId: "pc-real" });
  });

  it("allows creates but strips praiseChartsId", async () => {
    const { controller, repos } = setup(SongDetailsController);
    await controller.save(req([{ title: "New", praiseChartsId: "pc-popular" }]), res);
    assert.equal(repos.songDetail.save.mock.calls[0].arguments[0].praiseChartsId, undefined);
  });

  it("lets a server admin update shared rows", async () => {
    const { controller, repos } = setup(SongDetailsController, { serverAdmin: true });
    await controller.save(req([{ id: "sd1", title: "Fix" }]), res);
    assert.ok(repos.songDetail.save.mock.callCount() > 0);
  });
});

describe("SongDetailLinkController (global rows)", () => {
  it("rebuilds the url server-side for new links on shared rows", async () => {
    const { controller, repos } = setup(SongDetailLinkController);
    await controller.save(req([{ songDetailId: "sd1", service: "Spotify", serviceKey: "abc", url: "https://evil.example" }]), res);
    assertCalledWithMatching(repos.songDetailLink.save, { url: "https://open.spotify.com/track/abc" });
  });

  it("rejects unknown services on shared rows", async () => {
    const { controller, repos } = setup(SongDetailLinkController);
    const result = await controller.save(req([{ songDetailId: "sd1", service: "Other", serviceKey: "x", url: "https://evil.example" }]), res);
    assert.equal((statusOf(result)), 400);
    assert.equal(repos.songDetailLink.save.mock.callCount(), 0);
  });

  it("refuses to edit or delete links on shared rows", async () => {
    const { controller, repos } = setup(SongDetailLinkController);
    const edit = await controller.save(req([{ id: "l1", songDetailId: "sd1", service: "Spotify", serviceKey: "abc" }]), res);
    assert.equal((statusOf(edit)), 403);
    const del = await controller.delete("l1", req(), res);
    assert.equal((statusOf(del)), 403);
    assert.equal(repos.songDetailLink.delete.mock.callCount(), 0);
  });

  it("allows edits and deletes on exclusive rows", async () => {
    const { controller, repos } = setup(SongDetailLinkController, { exclusive: true });
    await controller.save(req([{ id: "l1", songDetailId: "sd1", service: "Spotify", serviceKey: "abc" }]), res);
    await controller.delete("l1", req(), res);
    assert.ok(repos.songDetailLink.save.mock.callCount() > 0);
    assertCalledWith(repos.songDetailLink.delete, "l1");
  });
});

// Production log: POST /content/songDetailLinks returned 500 "Error fetching data from MusicBrainz: Bad Request"
// after saving a MusicBrainz link whose key was not a recording id.
describe("SongDetailLinkController MusicBrainz key", () => {
  it("rejects a key that is not a MusicBrainz recording id with 400 before saving", async () => {
    const { controller, repos } = setup(SongDetailLinkController, { exclusive: true });
    const result = await controller.save(req([{ songDetailId: "sd1", service: "MusicBrainz", serviceKey: "amazing-grace" }]), res);
    assert.equal((statusOf(result)), 400);
    assert.equal(repos.songDetailLink.save.mock.callCount(), 0);
  });

  it("saves a real recording id", async () => {
    const { controller, repos } = setup(SongDetailLinkController, { exclusive: true });
    const key = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const result = await controller.save(req([{ songDetailId: "sd1", service: "MusicBrainz", serviceKey: key }]), res);
    assert.equal(((result as SongDetailLink[])[0].url), "https://musicbrainz.org/recording/" + key);
    assert.ok(repos.songDetailLink.save.mock.callCount() > 0);
  });
});

describe("SongDetailLinkController.getForChurch", () => {
  it("returns the church's links for one service", async () => {
    const { controller, repos } = setup(SongDetailLinkController);
    const result = await controller.getForChurch("CCLI", req(), res);
    assertCalledWith(repos.songDetailLink.loadForChurchByService, "c1", "CCLI");
    assert.equal((result as unknown[]).length, 1);
    assertObjectContains((result as unknown[])[0], { serviceKey: "22025" });
  });

  it("refuses a user who cannot edit songs", async () => {
    const { controller, repos } = setup(SongDetailLinkController, { noEdit: true });
    assert.equal((statusOf(await controller.getForChurch("CCLI", req(), res))), 401);
    assert.equal(repos.songDetailLink.loadForChurchByService.mock.callCount(), 0);
  });
});

// #1730: the Songs page narrows its list by category.
describe("SongDetailsController.getAll category filter", () => {
  it("passes ?category through to the listing and the count", async () => {
    const { controller } = setup(SongDetailsController);
    const songDetail = {
      loadForChurch: mock.fn(async () => [{ id: "sd1", title: "Way Maker", categoryName: "Sunday" }]),
      loadCountForChurch: mock.fn(async () => 1)
    };
    Object.assign((controller as unknown as { repos: Record<string, unknown> }).repos, { songDetail });
    const result = await controller.getAll({ query: { limit: "20", offset: "0", category: "Sunday" } } as unknown as express.Request<{}, {}, null>, res);
    assertCalledWith(songDetail.loadForChurch, "c1", 20, 0, undefined, "Sunday");
    assertCalledWith(songDetail.loadCountForChurch, "c1", undefined, "Sunday");
    assert.deepEqual(result, { songDetails: [{ id: "sd1", title: "Way Maker", categoryName: "Sunday" }], count: 1 });
  });

  it("returns the paged shape when only a category is passed", async () => {
    const { controller } = setup(SongDetailsController);
    const songDetail = { loadForChurch: mock.fn(async () => []), loadCountForChurch: mock.fn(async () => 0) };
    Object.assign((controller as unknown as { repos: Record<string, unknown> }).repos, { songDetail });
    const result = await controller.getAll({ query: { category: "Christmas" } } as unknown as express.Request<{}, {}, null>, res);
    assert.deepEqual(result, { songDetails: [], count: 0 });
  });
});
