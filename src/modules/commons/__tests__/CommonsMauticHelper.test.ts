import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { assertCalledWithArgs, clearCalls, objectContaining, stringContaining } from "./matchers.js";
import type { Repos } from "../repositories/index.js";
import type { Asset } from "../models/index.js";

mock.module("../../membership/helpers/MauticHelper.js", { exports: { MauticHelper: { createAndTag: mock.fn(async () => {}), createAndUpdate: mock.fn(async () => {}) } } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper: { notifyWriterFlag: mock.fn(async () => {}) } } });
mock.module("../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ user: { loadByIds: mock.fn(async (ids: string[]) => ids.map((id) => ({ id, email: `${id}@example.com`, firstName: "Wes", lastName: "Writer" }))) } })) } } });

const { CommonsMauticHelper, SAVE_BURST, UPLOAD_BURST } = await import("../helpers/CommonsMauticHelper.js");
const { MauticHelper } = await import("../../membership/helpers/MauticHelper.js");
const { CommonsMailHelper } = await import("../helpers/CommonsMailHelper.js");
const { RepoManager } = await import("../../../shared/infrastructure/RepoManager.js");
const clearAllMocks = () => clearCalls(MauticHelper.createAndTag, MauticHelper.createAndUpdate, CommonsMailHelper.notifyWriterFlag, RepoManager.getRepos);

type RepoMocks = { [K in keyof Repos]?: Partial<Repos[K]> };
/** a song with co-publishers beyond its main publisher, as the loadPublisherIds mock reads them */
type CoPublishedAsset = Asset & { co?: string[] };

function repos(opts: { songs?: number; saves?: number; recentSaves?: number; recentSongs?: number } = {}): Repos {
  const r: RepoMocks = {
    asset: { countPublishedSongs: mock.fn(async () => opts.songs ?? 0), loadSongPublisherIds: mock.fn(async () => ["writer00001", "writer00002"]), loadPublisherIds: mock.fn(async (a: CoPublishedAsset) => [a.publisherUserId, ...(a.co || [])]) },
    rating: { countSavesOfPublisher: mock.fn(async (_id: string, hours?: number) => (hours ? opts.recentSaves ?? 0 : opts.saves ?? 0)) },
    submission: { countNewSongsSubmittedSince: mock.fn(async () => opts.recentSongs ?? 0) }
  };
  return r as Repos;
}
const song = { id: "asset000001", assetType: "song", publisherUserId: "writer00001" };

describe("CommonsMauticHelper writer milestones", () => {
  beforeEach(() => clearAllMocks());

  it("pushes the writer's song and save counts onto their contact", async () => {
    await CommonsMauticHelper.syncWriter(repos({ songs: 12, saves: 57 }), "writer00001");
    assertCalledWith(MauticHelper.createAndUpdate, "writer00001@example.com", "Wes", "Writer", { wc_songs_published: 12, wc_song_saves: 57 });
  });

  it("syncs the writer, not the saver, when someone saves their song", async () => {
    await CommonsMauticHelper.afterSave(repos({ saves: 3 }), song, "saver000001", true);
    assertCalledWithArgs(MauticHelper.createAndUpdate, "writer00001@example.com", "Wes", "Writer", objectContaining({ wc_song_saves: 3 }));
  });

  it("syncs every co-publisher of the song", async () => {
    await CommonsMauticHelper.afterSave(repos({ saves: 3 }), { ...song, co: ["writer00002"] } as CoPublishedAsset, "saver000001", true);
    assertCalledWithArgs(MauticHelper.createAndUpdate, "writer00002@example.com", "Wes", "Writer", objectContaining({ wc_song_saves: 3 }));
    assert.equal(MauticHelper.createAndUpdate.mock.callCount(), 2);
  });

  it("ignores a writer saving their own song", async () => {
    await CommonsMauticHelper.afterSave(repos(), song, "writer00001", true);
    assert.equal(MauticHelper.createAndUpdate.mock.callCount(), 0);
  });

  it("flags once, on the save that crosses the daily line", async () => {
    await CommonsMauticHelper.afterSave(repos({ recentSaves: SAVE_BURST }), song, "saver000001", true);
    assertCalledWith(MauticHelper.createAndTag, "writer00001@example.com", "Wes", "Writer", "wc-flag-save-burst");
    assert.equal(CommonsMailHelper.notifyWriterFlag.mock.callCount(), 1);
    clearAllMocks();
    await CommonsMauticHelper.afterSave(repos({ recentSaves: SAVE_BURST + 1 }), song, "saver000001", true);
    assert.equal(CommonsMailHelper.notifyWriterFlag.mock.callCount(), 0);
  });

  it("does not flag on an unsave", async () => {
    await CommonsMauticHelper.afterSave(repos({ recentSaves: SAVE_BURST }), song, "saver000001", false);
    assert.equal(CommonsMailHelper.notifyWriterFlag.mock.callCount(), 0);
  });

  it("flags an account that sends a day's worth of new songs", async () => {
    await CommonsMauticHelper.afterSubmit(repos({ recentSongs: UPLOAD_BURST - 1 }), "writer00001");
    assert.equal(CommonsMailHelper.notifyWriterFlag.mock.callCount(), 0);
    await CommonsMauticHelper.afterSubmit(repos({ recentSongs: UPLOAD_BURST }), "writer00001");
    assertCalledWith(MauticHelper.createAndTag, "writer00001@example.com", "Wes", "Writer", "wc-flag-upload-burst");
    assertCalledWithArgs(CommonsMailHelper.notifyWriterFlag, "writer00001@example.com", "Wes Writer", stringContaining(`${UPLOAD_BURST} new songs`));
  });

  it("resyncs every song publisher nightly", async () => {
    assert.deepEqual(await CommonsMauticHelper.syncAllWriters(repos()), { writers: 2 });
    assert.equal(MauticHelper.createAndUpdate.mock.callCount(), 2);
  });
});
