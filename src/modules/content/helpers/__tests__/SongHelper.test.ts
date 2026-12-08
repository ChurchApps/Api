import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { Arrangement, Song, SongDetail } from "../../models/index.js";

const RepoManager = { getRepos: mock.fn() };
const PraiseChartsHelper = { findBestMatch: mock.fn(), loadRaw: mock.fn(), appendDetails: mock.fn(), load: mock.fn() };
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager } });
mock.module("../PraiseChartsHelper.js", { exports: { PraiseChartsHelper } });

const { SongHelper } = await import("../SongHelper.js");

const makeRepos = () => ({
  arrangement: {
    loadByFreeShowId: mock.fn(async (): Promise<unknown> => null),
    loadBySongDetailId: mock.fn(async (): Promise<unknown> => []),
    save: mock.fn(async (a: Arrangement) => ({ ...a, id: a.id ?? "arr_new" }))
  },
  songDetailLink: {
    loadByServiceAndKey: mock.fn(async (): Promise<unknown> => null),
    loadForSongDetail: mock.fn(async (): Promise<unknown> => []),
    save: mock.fn()
  },
  songDetail: {
    loadGlobal: mock.fn(),
    loadByPraiseChartsId: mock.fn(),
    save: mock.fn(async (sd: SongDetail) => ({ ...sd, id: "sd_new" }))
  },
  song: { save: mock.fn(async (s: Song) => ({ ...s, id: "song_new" })) },
  arrangementKey: { save: mock.fn() }
});

describe("SongHelper.importSong (FreeShow import)", () => {
  let repos: ReturnType<typeof makeRepos>;

  beforeEach(() => {
    repos = makeRepos();
    RepoManager.getRepos.mock.mockImplementation(async () => repos);
    PraiseChartsHelper.findBestMatch = mock.fn();
  });

  afterEach(() => {
    RepoManager.getRepos.mock.resetCalls();
    for (const fn of Object.values(PraiseChartsHelper)) fn.mock.resetCalls();
  });

  it("reuses an existing arrangement matched by freeShowId without creating anything", async () => {
    repos.arrangement.loadByFreeShowId.mock.mockImplementation(async () => ({ id: "arr_existing", songId: "s1", freeShowId: "fs1" }));
    const result = await SongHelper.importSong("c1", { freeShowId: "fs1", title: "T" });
    assertObjectContains(result, { id: "arr_existing" });
    assert.equal(repos.song.save.mock.callCount(), 0);
    assert.equal(repos.arrangement.save.mock.callCount(), 0);
  });

  it("returns the Arrangement (not the SongDetail) when matched by CCLI number", async () => {
    repos.songDetailLink.loadByServiceAndKey.mock.mockImplementation(async () => ({ songDetailId: "sd1" }));
    repos.songDetail.loadGlobal.mock.mockImplementation(async () => ({ id: "sd1", title: "Amazing Grace", artist: "Newton" }));
    repos.arrangement.loadBySongDetailId.mock.mockImplementation(async () => [{ id: "arr1", songId: "s1", songDetailId: "sd1", name: "Default" }]);
    const result: Arrangement & { title?: string } = await SongHelper.importSong("c1", { freeShowId: "fs2", ccliNumber: "12345", title: "Amazing Grace" });
    assertObjectContains(result, { id: "arr1", songId: "s1" });
    assert.equal(result.title, undefined); // a leaked SongDetail would carry title (the old bug)
    assert.equal(repos.song.save.mock.callCount(), 0);
  });

  it("creates a Song carrying songDetailId when PraiseCharts matches", async () => {
    PraiseChartsHelper.findBestMatch.mock.mockImplementation(async () => ({ praiseChartsId: "pc1", title: "New Song", keySignature: "G" }));
    repos.songDetail.loadByPraiseChartsId.mock.mockImplementation(async () => ({ id: "sd9", praiseChartsId: "pc1", title: "New Song", keySignature: "G" }));
    const result = await SongHelper.importSong("c1", { freeShowId: "fs3", title: "New Song" });
    assert.equal(repos.song.save.mock.callCount(), 1);
    assertObjectContains(repos.song.save.mock.calls[0].arguments[0], { songDetailId: "sd9" });
    assertObjectContains(repos.arrangement.save.mock.calls[0].arguments[0], { songId: "song_new", freeShowId: "fs3" });
    assertObjectContains(result, { id: "arr_new" });
  });

  it("falls back to a custom song (with songDetailId + lyrics + freeShowId) when PraiseCharts finds nothing", async () => {
    PraiseChartsHelper.findBestMatch.mock.mockImplementation(async () => null);
    const result = await SongHelper.importSong("c1", { freeShowId: "fs4", title: "Indie", artist: "Local", lyrics: "la la" });
    assert.equal(repos.songDetail.save.mock.callCount(), 1);
    assertObjectContains(repos.song.save.mock.calls[0].arguments[0], { songDetailId: "sd_new" });
    assertObjectContains(repos.arrangement.save.mock.calls[0].arguments[0], { freeShowId: "fs4", lyrics: "la la" });
    assertObjectContains(result, { id: "arr_new" });
  });
});
