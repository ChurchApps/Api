import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { clearCalls, onceEach } from "./matchers.js";
import type { Repos } from "../repositories/index.js";
import type { Submission } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const PublishHelper = { discardProposed: mock.fn(async () => {}), syncOutput: mock.fn(async (): Promise<{ added: number; removed: number } | null> => null) };
const CommonsMailHelper = { notifyReviewerDigest: mock.fn(async (_pending: number, _old: number) => {}) };
mock.module("../helpers/PublishHelper.js", { exports: { PublishHelper } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper } });
const clearAllMocks = () => clearCalls(PublishHelper.discardProposed, PublishHelper.syncOutput, CommonsMailHelper.notifyReviewerDigest);

const { MaintenanceHelper } = await import("../helpers/MaintenanceHelper.js");

type RepoMocks = { [K in keyof Repos]?: Partial<Repos[K]> };

function repos(overrides: RepoMocks = {}) {
  const r: RepoMocks = {
    asset: { pruneDownloads: mock.fn(async () => 2), loadById: mock.fn(async () => ({ id: "asset000001", status: "pending" })) },
    submission: {
      loadStaleDrafts: mock.fn(async (): Promise<Submission[]> => []),
      countByStatus: mock.fn(async () => 0),
      countPendingOlderThan: mock.fn(async () => 0)
    }
  };
  for (const [k, v] of Object.entries(overrides)) Object.assign(r[k as keyof Repos], v);
  return r as Repos;
}

describe("MaintenanceHelper.nightly", () => {
  beforeEach(() => clearAllMocks());

  it("skips the reviewer digest when the pending queue is empty", async () => {
    const r = repos();
    const result = await MaintenanceHelper.nightly(r);
    assert.deepEqual(result, { prunedDownloads: 2, deletedDrafts: 0 });
    assert.equal(CommonsMailHelper.notifyReviewerDigest.mock.callCount(), 0);
    assert.equal(r.submission.countPendingOlderThan.mock.callCount(), 0);
  });

  it("emails a digest with the pending count and how many are older than 72h", async () => {
    const r = repos({ submission: { countByStatus: mock.fn(async () => 3), countPendingOlderThan: mock.fn(async () => 1) } });
    await MaintenanceHelper.nightly(r);
    assertCalledWith(r.submission.countByStatus, "pending");
    assertCalledWith(r.submission.countPendingOlderThan, 72);
    assertCalledWith(CommonsMailHelper.notifyReviewerDigest, 3, 1);
  });

  it("still prunes drafts when the digest throws", async () => {
    CommonsMailHelper.notifyReviewerDigest.mock.mockImplementationOnce(async () => { throw new Error("ses down"); });
    const err = mock.method(console, "error", () => {});
    const r = repos({
      submission: {
        loadStaleDrafts: mock.fn(async () => [{ id: "sub00000009", assetId: "asset000001" }]),
        countByStatus: mock.fn(async () => 1),
        countPendingOlderThan: mock.fn(async () => 0)
      }
    });
    const result = await MaintenanceHelper.nightly(r);
    assert.equal(result.deletedDrafts, 1);
    assert.notEqual(PublishHelper.discardProposed.mock.callCount(), 0);
    assert.notEqual(err.mock.callCount(), 0);
    err.mock.restore();
  });
});

describe("MaintenanceHelper.syncRecentOutput", () => {
  beforeEach(() => clearAllMocks());

  it("continues after a failed package and reports it to the job log", async () => {
    const r: RepoMocks = { submission: { loadRecentlyApprovedSongIds: mock.fn(async () => ["broken", "next"]) } };
    PublishHelper.syncOutput.mock.mockImplementationOnce(async () => { throw new Error("storage unavailable"); });
    await assert.rejects(MaintenanceHelper.syncRecentOutput(r as Repos), /broken/);
    assertCalledWith(PublishHelper.syncOutput, r, "next");
  });

  it("syncs output/ for songs approved in the last week and totals what changed, skipping songs with no pipeline package", async () => {
    const r: RepoMocks = { submission: { loadRecentlyApprovedSongIds: mock.fn(async () => ["song0000001", "song0000002"]) } };
    onceEach(PublishHelper.syncOutput, async () => ({ added: 3, removed: 1 }), async () => null);
    assert.deepEqual(await MaintenanceHelper.syncRecentOutput(r as Repos), { songs: 1, added: 3, removed: 1 });
    assertCalledWith(r.submission.loadRecentlyApprovedSongIds, 7);
    assertCalledWith(PublishHelper.syncOutput, r, "song0000002");
  });
});
