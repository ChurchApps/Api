import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { clearCalls, onceEach } from "./matchers.js";
import type { Repos } from "../repositories/index.js";
import type { Submission } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const PublishHelper = { discardProposed: mock.fn(async () => {}), syncOutput: mock.fn(async (): Promise<{ added: number; removed: number } | null> => null) };
const CommonsMailHelper = { notifyReviewerDigest: mock.fn(async (_pending: number, _old: number) => {}), notifyDraftsExpiring: mock.fn(async (_userId: string, _drafts: Submission[], _days: number) => true) };
mock.module("../helpers/PublishHelper.js", { exports: { PublishHelper } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper } });
const clearAllMocks = () => clearCalls(PublishHelper.discardProposed, PublishHelper.syncOutput, CommonsMailHelper.notifyReviewerDigest, CommonsMailHelper.notifyDraftsExpiring);

const { MaintenanceHelper } = await import("../helpers/MaintenanceHelper.js");

type RepoMocks = { [K in keyof Repos]?: Partial<Repos[K]> };

function repos(overrides: RepoMocks = {}) {
  const r: RepoMocks = {
    asset: { pruneDownloads: mock.fn(async () => 2), loadById: mock.fn(async () => ({ id: "asset000001", status: "pending" })) },
    submission: {
      loadOldDrafts: mock.fn(async (): Promise<Submission[]> => []),
      markDeletionWarned: mock.fn(async () => {}),
      countByStatus: mock.fn(async () => 0),
      countPendingOlderThan: mock.fn(async () => 0)
    }
  };
  for (const [k, v] of Object.entries(overrides)) Object.assign(r[k as keyof Repos], v);
  return r as Repos;
}

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

describe("MaintenanceHelper.nightly", () => {
  beforeEach(() => clearAllMocks());

  it("skips the reviewer digest when the pending queue is empty", async () => {
    const r = repos();
    const result = await MaintenanceHelper.nightly(r);
    assert.deepEqual(result, { prunedDownloads: 2, deletedDrafts: 0, warnedDrafts: 0 });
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
        loadOldDrafts: mock.fn(async () => [{ id: "sub00000009", assetId: "asset000001", createdAt: daysAgo(100), payload: { deletionWarnedAt: daysAgo(15).toISOString() } }]),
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

describe("MaintenanceHelper draft retention", () => {
  beforeEach(() => clearAllMocks());
  const draft = (fields: Partial<Submission>): Submission => ({ id: "sub00000001", assetId: "asset000001", submittedBy: "user0000001", status: "draft", createdAt: daysAgo(200), ...fields });
  const run = async (...drafts: Submission[]) => {
    const r = repos({ submission: { loadOldDrafts: mock.fn(async () => drafts) } });
    return { r, result: await MaintenanceHelper.nightly(r) };
  };
  const warned = (days: number) => ({ deletionWarnedAt: daysAgo(days).toISOString() });

  it("emails the writer before deleting an idle draft, however old it is", async () => {
    const { r, result } = await run(draft({}), draft({ id: "sub00000002" }), draft({ id: "sub00000003", submittedBy: "user0000002" }));
    assert.equal(result.deletedDrafts, 0);
    assert.equal(result.warnedDrafts, 3);
    assert.equal(PublishHelper.discardProposed.mock.callCount(), 0);
    assert.equal(CommonsMailHelper.notifyDraftsExpiring.mock.callCount(), 2); // one mail per writer
    assert.deepEqual(CommonsMailHelper.notifyDraftsExpiring.mock.calls[0].arguments[1].map((d) => d.id), ["sub00000001", "sub00000002"]);
    assert.equal((r.submission.markDeletionWarned as ReturnType<typeof mock.fn>).mock.callCount(), 3);
  });

  it("deletes only after 90 idle days and 14 days' notice", async () => {
    assert.equal((await run(draft({ payload: warned(13) }))).result.deletedDrafts, 0);
    assert.equal((await run(draft({ createdAt: daysAgo(89), payload: warned(20) }))).result.deletedDrafts, 0);
    assert.equal((await run(draft({ payload: warned(15) }))).result.deletedDrafts, 1);
  });

  it("never deletes or warns about a draft a reviewer sent back", async () => {
    const { result } = await run(draft({ reviewReason: "changes", reviewedAt: daysAgo(150), payload: warned(100) }));
    assert.deepEqual([result.deletedDrafts, result.warnedDrafts], [0, 0]);
    assert.equal(CommonsMailHelper.notifyDraftsExpiring.mock.callCount(), 0);
  });

  it("counts from the last edit, send or review, not from when the draft was started", async () => {
    for (const recent of [{ payload: { draftEditedAt: daysAgo(3).toISOString() } }, { submittedAt: daysAgo(3) }, { reviewedAt: daysAgo(3) }]) {
      const { result } = await run(draft(recent));
      assert.deepEqual([result.deletedDrafts, result.warnedDrafts], [0, 0]);
    }
  });

  it("tries again the next night when the warning could not be sent", async () => {
    CommonsMailHelper.notifyDraftsExpiring.mock.mockImplementationOnce(async () => false);
    const { r, result } = await run(draft({}));
    assert.equal(result.warnedDrafts, 0);
    assert.equal((r.submission.markDeletionWarned as ReturnType<typeof mock.fn>).mock.callCount(), 0);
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
