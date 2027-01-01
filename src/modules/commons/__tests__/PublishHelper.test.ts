import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import { any, anything, asMock, assertCalledWithArgs, assertLastCalledWith, assertMatches, calledWith, clearMocksIn, not, objectContaining, onceEach } from "./matchers.js";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type { SourceRow } from "../helpers/publishHooks/index.js";
import type { Asset, AssetFile, Contributor, Song, Submission } from "../models/index.js";
import type { Repos } from "../repositories/Repos.js";
import type { AssetRepo } from "../repositories/AssetRepo.js";
import type { AssetFileRepo } from "../repositories/AssetFileRepo.js";
import type { AuthorRepo } from "../repositories/AuthorRepo.js";
import type { SongRepo } from "../repositories/SongRepo.js";
import type { SongScoreRepo } from "../repositories/SongScoreRepo.js";
import type { SubmissionRepo } from "../repositories/SubmissionRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
// jest.requireActual: the real PackageLayout, loaded after the mocks above.
const L = await import("../helpers/PackageLayout.js");
const liveKey = (a: Asset, n: string) => (L.isPackageKey(n) ? `commons/${n}` : `commons/assets/${a.assetType}/${a.id}/${n}`);
mock.module("../helpers/ContentLibraryHelper.js", {
  exports: {
    ContentLibraryHelper: {
      livePrefix: (a: Asset) => `commons/assets/${a.assetType}/${a.id}`,
      liveKey,
      packagePrefix: (dir: string) => `commons/${dir}`,
      fileKey: (a: Asset, files: AssetFile[], n: string) => liveKey(a, L.findByBase(files, a.assetType, n)?.name || L.packageKey(L.packageDirFrom(files), a.assetType, n)),
      pendingPrefix: (id: string) => `commons/pending/${id}`,
      pendingKey: (id: string, n: string) => `commons/pending/${id}/${n}`,
      promote: mock.fn(async () => true),
      store: mock.fn(async () => {}),
      removeKey: mock.fn(async () => {}),
      removePrefix: mock.fn(async () => {}),
      readKey: mock.fn(async (): Promise<null> => null),
      listLiveKeys: mock.fn(async (): Promise<string[]> => []),
      sha256: () => "hash",
      role: (n: string) => n.replace(/\.[^.]+$/, ""),
      songJson: () => ({}),
      renderChordpro: () => "{title: x}\n"
    }
  }
});
mock.module("../helpers/NamesHelper.js", { exports: { userNames: mock.fn(async () => ({ owner000001: "Owner", stranger0001: "Stranger Sam" })) } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper: { notifyApproved: mock.fn(async () => {}), notifyRejected: mock.fn(async () => {}), notifyChangesRequested: mock.fn(async () => {}) } } });

const { PublishHelper } = await import("../helpers/PublishHelper.js");
const { ContentLibraryHelper } = await import("../helpers/ContentLibraryHelper.js");
const { CommonsMailHelper } = await import("../helpers/CommonsMailHelper.js");
const NamesHelper = await import("../helpers/NamesHelper.js");
const clearAllMocks = () => clearMocksIn(ContentLibraryHelper, CommonsMailHelper, NamesHelper);

const asset = (): Asset => ({ id: "asset000001", assetType: "song", name: "Old", language: "English", status: "published", publisherUserId: "owner000001", publishedAt: new Date("2026-01-01"), publishedSubmissionId: "sub00000000" });
// the package a legacy or brand-new song lands in: the title and language at the time of the approve (the payload renames it)
const PKG = "songs/en/new-name-asset000001";
// a song already in the layout keeps its frozen folder whatever its title becomes
const FROZEN = "songs/en/public-domain/old-asset000001";
const LEGACY = "commons/assets/song/asset000001";
const qualityDetail = { heuristic: 30, parts: ["demo", "key"], llm: 0, notes: "completeness heuristic only — not an AI judgment" };
const submission = (): Submission => ({ id: "sub00000001", assetId: "asset000001", submittedBy: "stranger0001", status: "pending", triageScore: 30, payload: { name: "New Name", tags: " grace , praise ", license: "WC", qualityDetail, detail: { writer: "Fanny Crosby", chordPro: "Verse 1\r\n[G]Sing", bpm: 80 } } });

type RepoFns = {
  asset: Pick<AssetRepo, "update" | "delete" | "loadById">;
  submission: Pick<SubmissionRepo, "update" | "countApproved" | "loadByAsset" | "delete" | "loadById">;
  assetFile: Pick<AssetFileRepo, "loadBySubmission" | "loadOne" | "loadLive" | "update" | "delete" | "upsert" | "deleteBySubmission" | "deleteByAsset">;
  song: Pick<SongRepo, "loadSatellite" | "upsert" | "loadById">;
  author: Pick<AuthorRepo, "loadIdByName" | "findOrCreate" | "loadById" | "update">;
  songScore: Pick<SongScoreRepo, "deleteDoctrine" | "deleteSingability">;
};
type Mocked<T> = { [F in keyof T]: Mock<T[F] extends (...args: never[]) => unknown ? T[F] : never> };
type RepoMocks = { [K in keyof RepoFns]: Mocked<RepoFns[K]> };
type SyncFns = {
  assetFile?: Partial<Pick<AssetFileRepo, "loadLive" | "create" | "delete">>;
  submission?: Partial<Pick<SubmissionRepo, "loadHistory">>;
  song?: Partial<Pick<SongRepo, "loadSatellite" | "update">>;
};
type SyncMocks = { [K in keyof SyncFns]-?: Mocked<Required<SyncFns[K]>> };
// every function passed in is a mock.fn; syncOutput only touches these repos
const syncRepos = (parts: SyncFns) => parts as SyncMocks & Repos;

function repos(files: AssetFile[] = [], liveFiles: AssetFile[] = []) {
  const live = [...liveFiles];
  const r: RepoFns = {
    asset: { update: mock.fn(async () => {}), delete: mock.fn(async () => {}), loadById: mock.fn(async () => asset()) },
    submission: {
      update: mock.fn(async () => {}),
      countApproved: mock.fn(async () => 1),
      loadByAsset: mock.fn(async (): Promise<Submission[]> => []),
      delete: mock.fn(async () => {}),
      loadById: mock.fn(async (): Promise<Submission | undefined> => undefined)
    },
    assetFile: {
      loadBySubmission: mock.fn(async () => files),
      loadOne: mock.fn(async (_a: string, name: string) => live.find((f) => f.name === name)),
      loadLive: mock.fn(async () => live),
      // mirrors the DB: clearing submissionId makes a proposed row live; delete drops a live row
      update: mock.fn(async (id: string, fields: Partial<AssetFile>) => {
        const promoted = fields.submissionId === null && files.find((f) => f.id === id);
        if (promoted) live.push({ ...promoted, ...fields });
      }),
      delete: mock.fn(async (id: string) => {
        const i = live.findIndex((f) => f.id === id);
        if (i >= 0) live.splice(i, 1);
      }),
      upsert: mock.fn(async (f: AssetFile) => { live.push(f); return f; }),
      deleteBySubmission: mock.fn(async () => {}),
      deleteByAsset: mock.fn(async () => {})
    },
    song: { loadSatellite: mock.fn(async (): Promise<Song | undefined> => ({ assetId: "asset000001", hymnalCount: 3, contributors: null })), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", title: "New Name" })) },
    author: { loadIdByName: mock.fn(async (): Promise<string | undefined> => undefined), findOrCreate: mock.fn(async () => "author00001"), loadById: mock.fn(async () => ({ id: "author00001", name: "Fanny Crosby" })), update: mock.fn(async () => {}) },
    songScore: { deleteDoctrine: mock.fn(async () => {}), deleteSingability: mock.fn(async () => {}) }
  };
  // every repo function above is a mock.fn; PublishHelper only touches these six repos
  return r as RepoMocks & Repos;
}

describe("PublishHelper.approve", () => {
  beforeEach(() => clearAllMocks());

  it("applies generic fields, promotes add/replace/remove files into the package's sources/, runs the song hook and manifest, then flips both rows", async () => {
    const proposed = [
      { id: "pf1", name: "tune.abc", action: "add" },
      { id: "pf2", name: "demoAudio.mp3", action: "replace" },
      { id: "pf3", name: "sheetPdf.pdf", action: "remove" }
    ];
    const r = repos(proposed, [{ id: "lf1", name: "sources/demoAudio.mp3" }, { id: "lf2", name: "sources/sheetPdf.pdf" }]);
    const a = asset();
    await PublishHelper.approve(r, submission(), a, "admin000001", "nice");

    assertCalledWithArgs(r.asset.update, "asset000001", objectContaining({ name: "New Name", tags: "Grace, Praise", license: "WC" }));
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/tune.abc", `commons/${PKG}/sources/tune.abc`);
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/demoAudio.mp3", `commons/${PKG}/sources/demoAudio.mp3`);
    // the legacy copies: the removed file, and the one a re-upload superseded into the package
    assertCalledWith(ContentLibraryHelper.removeKey, `${LEGACY}/sources/sheetPdf.pdf`);
    assertCalledWith(ContentLibraryHelper.removeKey, `${LEGACY}/sources/demoAudio.mp3`);
    assert.equal(ContentLibraryHelper.removeKey.mock.callCount(), 2);
    assertCalledWith(r.assetFile.delete, "lf1");
    assertCalledWith(r.assetFile.delete, "lf2");
    assertCalledWith(r.assetFile.delete, "pf3");
    assertCalledWith(r.assetFile.update, "pf1", { submissionId: null, action: "add", name: `${PKG}/sources/tune.abc` });
    assertCalledWith(r.assetFile.update, "pf2", { submissionId: null, action: "add", name: `${PKG}/sources/demoAudio.mp3` });

    assertCalledWith(r.author.findOrCreate, "Fanny Crosby");
    assert.equal(r.author.findOrCreate.mock.callCount(), 1);
    assertCalledWithArgs(r.song.upsert, objectContaining({ assetId: "asset000001", authorId: "author00001", chordPro: "Verse 1\n[G]Sing", bpm: 80, hymnalCount: 3, qualityScore: 30, qualityDetail: JSON.stringify(qualityDetail) }));
    // the hook's song.json + lyrics and the sources manifest, in the pipeline layout under the package path
    const written = asMock(ContentLibraryHelper.store).mock.calls.map((c) => c.arguments[0]);
    assert.deepEqual(written.sort(), [`commons/${PKG}/song.json`, `commons/${PKG}/sources/lyrics.chordpro`, `commons/${PKG}/sources/manifest.json`]);
    assertCalledWithArgs(r.assetFile.upsert, objectContaining({ name: `${PKG}/song.json`, submissionId: null }));
    // nothing here was uploaded by a person (no uploadedBy), so the manifest has no rows yet
    assert.deepEqual(manifestWritten(), { files: [] });

    assertLastCalledWith(r.asset.update, "asset000001", objectContaining({ status: "published", publishedSubmissionId: "sub00000001", publishedAt: a.publishedAt }));
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({
      status: "approved",
      reviewedBy: "admin000001",
      reviewNote: "nice",
      filesChanged: [{ name: `${PKG}/sources/tune.abc`, action: "add" }, { name: `${PKG}/sources/demoAudio.mp3`, action: "replace" }, { name: "sources/sheetPdf.pdf", action: "remove" }]
    }));
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/pending/sub00000001");
    // nothing built yet: the email waits for syncOutput's first registration of output/
    assert.equal(CommonsMailHelper.notifyApproved.mock.callCount(), 0);
  });

  it("places art in sources/, renames the browser thumb onto the pipeline thumb, and supersedes a same-named file in another folder", async () => {
    const proposed = [
      { id: "pf1", name: "art.png", action: "add" },
      { id: "pf2", name: "art-thumb.webp", action: "add" },
      { id: "pf3", name: "score.musicxml", action: "add" }
    ];
    const r = repos(proposed, [{ id: "lf1", name: "derivatives/cover-thumb.webp" }, { id: "lf2", name: "derivatives/score.musicxml" }]);
    await PublishHelper.approve(r, submission(), asset(), "admin000001");
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/art.png", `commons/${PKG}/sources/art.png`);
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/art-thumb.webp", `commons/${PKG}/output/composition/cover-thumb.webp`);
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/score.musicxml", `commons/${PKG}/sources/score.musicxml`);
    // both legacy files are superseded by the package copies
    assert.equal(ContentLibraryHelper.removeKey.mock.callCount(), 2);
    assertCalledWith(ContentLibraryHelper.removeKey, `${LEGACY}/derivatives/cover-thumb.webp`);
    assertCalledWith(ContentLibraryHelper.removeKey, `${LEGACY}/derivatives/score.musicxml`);
    assertCalledWith(r.assetFile.delete, "lf1");
    assertCalledWith(r.assetFile.delete, "lf2");
    assertCalledWith(r.assetFile.update, "pf2", { submissionId: null, action: "add", name: `${PKG}/output/composition/cover-thumb.webp` });
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ filesChanged: [{ name: `${PKG}/sources/art.png`, action: "add" }, { name: `${PKG}/output/composition/cover-thumb.webp`, action: "replace" }, { name: `${PKG}/sources/score.musicxml`, action: "replace" }] }));
    // the hook sees the placed names and still reads the score by basename
    assertCalledWithArgs(r.song.upsert, objectContaining({ scoreSource: "master", confidence: "score" }));
  });

  it("leaves a non-song asset's files flat", async () => {
    const r = repos([{ id: "pf1", name: "thumb.png", action: "add" }], [{ id: "lf1", name: "content.fstemplate" }]);
    const a: Asset = { id: "asset000002", assetType: "freeshow/template", status: "published", publisherUserId: "owner000001", publishedSubmissionId: "sub00000000" };
    await PublishHelper.approve(r, { ...submission(), payload: { name: "Wide", license: "CC0" } }, a, "admin000001");
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/thumb.png", "commons/assets/freeshow/template/asset000002/thumb.png");
    assertCalledWith(r.assetFile.update, "pf1", { submissionId: null, action: "add", name: "thumb.png" });
    assert.deepEqual(asMock(ContentLibraryHelper.store).mock.calls.map((c) => c.arguments[0]), ["commons/assets/freeshow/template/asset000002/manifest.json"]);
  });

  it("partial approve: declined files are neither promoted nor kept, and the record says why", async () => {
    const proposed = [
      { id: "pf1", name: "tune.abc", action: "add" },
      { id: "pf2", name: "demoAudio.mp3", action: "replace" },
      { id: "pf3", name: "sheetPdf.pdf", action: "add" }
    ];
    const r = repos(proposed, [{ id: "lf1", name: "sources/demoAudio.mp3" }]);
    const declined = [{ name: "sheetPdf.pdf", reason: "blurry scan" }, { name: "demoAudio.mp3", reason: "clipping" }];
    await PublishHelper.approve(r, submission(), asset(), "admin000001", "score is good", declined);

    assert.equal(ContentLibraryHelper.promote.mock.callCount(), 1);
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/tune.abc", `commons/${PKG}/sources/tune.abc`);
    assertCalledWith(r.assetFile.delete, "pf2");
    assertCalledWith(r.assetFile.delete, "pf3");
    assert.ok(!calledWith(r.assetFile.delete, "lf1"));
    assert.equal(r.assetFile.update.mock.callCount(), 1);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({
      status: "approved",
      filesChanged: [
        { name: `${PKG}/sources/tune.abc`, action: "add" },
        { name: "demoAudio.mp3", action: "declined", reason: "clipping" },
        { name: "sheetPdf.pdf", action: "declined", reason: "blurry scan" }
      ]
    }));
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/pending/sub00000001");
    // a new song: the email (with these reasons, read back from filesChanged) waits for its first build
    assert.equal(CommonsMailHelper.notifyApproved.mock.callCount(), 0);
  });

  it("stamps publishedAt on a first approval and skips the satellite for hook-less types", async () => {
    const r = repos([{ id: "pf1", name: "content.fstemplate", action: "add" }]);
    const a: Asset = { id: "asset000002", assetType: "freeshow/template", status: "pending", publisherUserId: "owner000001" };
    await PublishHelper.approve(r, { ...submission(), payload: { name: "Wide", license: "CC0", detail: { appMinVersion: "1.4" } } }, a, "admin000001");
    assert.equal(r.song.upsert.mock.callCount(), 0);
    assertLastCalledWith(r.asset.update, "asset000002", objectContaining({ status: "published", publishedAt: any(Date) }));
    const manifest = JSON.parse(asMock(ContentLibraryHelper.store).mock.calls[0].arguments[2].toString());
    assert.deepEqual(manifest.detail, { appMinVersion: "1.4" });
  });

  it("findOrCreate each writer name instead of the combined byline", async () => {
    const r = repos();
    r.author.findOrCreate.mock.mockImplementation(async (name: string) => name === "Ada" ? "authorAda001" : "authorBbb001");
    const sub = { ...submission(), payload: { ...submission().payload, detail: { writer: "Ada & Bea", chordPro: "[C]x" } } };
    await PublishHelper.approve(r, sub, asset(), "admin000001");
    assert.deepEqual(r.author.findOrCreate.mock.calls.map((c) => c.arguments[0]), ["Ada", "Bea"]);
    assertCalledWithArgs(r.song.upsert, objectContaining({ authorId: "authorAda001" }));
  });

  it("splits writers on commas and 'and' and keeps the first author as authorId", async () => {
    const r = repos();
    const ids: Record<string, string> = { Ada: "a1", Bea: "a2", Cy: "a3" };
    r.author.findOrCreate.mock.mockImplementation(async (name: string) => ids[name]);
    const sub = { ...submission(), payload: { ...submission().payload, detail: { writer: "Ada, Bea and Cy", chordPro: "[C]x" } } };
    await PublishHelper.approve(r, sub, asset(), "admin000001");
    assert.deepEqual(r.author.findOrCreate.mock.calls.map((c) => c.arguments[0]), ["Ada", "Bea", "Cy"]);
    assertCalledWithArgs(r.song.upsert, objectContaining({ authorId: "a1" }));
  });

  it("claims the author row for the publisher when their song credits one new writer", async () => {
    const r = repos();
    await PublishHelper.approve(r, { ...submission(), submittedBy: "owner000001" }, asset(), "admin000001");
    assertCalledWith(r.author.update, "author00001", { userId: "owner000001" });
  });

  it("never lets a third party's approved change claim the author row", async () => {
    const r = repos();
    await PublishHelper.approve(r, submission(), asset(), "admin000001");
    assert.equal(r.author.update.mock.callCount(), 0);
  });

  it("keeps an unpublished asset down and ignores a proposed publisher church", async () => {
    const r = repos();
    const sub = { ...submission(), payload: { ...submission().payload, publisherChurchId: "CHUother0001" } };
    await PublishHelper.approve(r, sub, { ...asset(), status: "unpublished" }, "admin000001");
    assertLastCalledWith(r.asset.update, "asset000001", { publishedSubmissionId: "sub00000001" });
    assert.equal(r.asset.update.mock.calls.some((c) => "publisherChurchId" in c.arguments[1] || c.arguments[1].status === "published"), false);
  });

  it("leaves an already claimed author row alone", async () => {
    const r = repos();
    r.author.loadById.mock.mockImplementation(async () => ({ id: "author00001", name: "Fanny Crosby", userId: "someoneelse" }));
    await PublishHelper.approve(r, { ...submission(), submittedBy: "owner000001" }, asset(), "admin000001");
    assert.equal(r.author.update.mock.callCount(), 0);
  });

  it("does not claim an author row for a co-written song", async () => {
    const r = repos();
    const sub = { ...submission(), payload: { ...submission().payload, detail: { writer: "Ada & Bea", chordPro: "[C]x" } } };
    await PublishHelper.approve(r, sub, asset(), "admin000001");
    assert.equal(r.author.update.mock.callCount(), 0);
  });

  it("fails loudly when a pending object is missing so the approve can be retried", async () => {
    asMock(ContentLibraryHelper.promote).mock.mockImplementationOnce(async () => (false));
    const r = repos([{ id: "pf1", name: "tune.abc", action: "add" }]);
    await assert.rejects(PublishHelper.approve(r, submission(), asset(), "admin000001"), { message: /pending file missing/ });
    assert.equal(r.submission.update.mock.callCount(), 0);
    assert.equal(CommonsMailHelper.notifyApproved.mock.callCount(), 0);
  });
});

describe("PublishHelper.reject / discard / remove", () => {
  beforeEach(() => clearAllMocks());

  it("records the reason and note, purges pending files, and leaves a published asset untouched", async () => {
    const r = repos();
    await PublishHelper.reject(r, submission(), asset(), "admin000001", "quality", "needs a chorus");
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ status: "rejected", reviewReason: "quality", reviewNote: "needs a chorus" }));
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/pending/sub00000001");
    assertCalledWith(r.assetFile.deleteBySubmission, "sub00000001");
    assert.equal(r.asset.delete.mock.callCount(), 0);
    assertCalledWithArgs(CommonsMailHelper.notifyRejected, objectContaining({ id: "sub00000001" }), "quality", "needs a chorus");
  });

  it("deletes a never-published asset when its only submission is rejected", async () => {
    const r = repos();
    await PublishHelper.reject(r, submission(), { ...asset(), status: "pending" }, "admin000001", "duplicate", "already in the library");
    assertCalledWith(r.assetFile.deleteByAsset, "asset000001");
    assertCalledWith(r.asset.delete, "asset000001");
  });

  it("keeps a pending asset alive while another draft or pending submission exists", async () => {
    const r = repos();
    r.submission.loadByAsset.mock.mockImplementationOnce(async () => ([{ id: "sub00000009", status: "draft" }]));
    await PublishHelper.discardProposed(r, submission(), { ...asset(), status: "pending" }, true);
    assertCalledWith(r.submission.delete, "sub00000001");
    assert.equal(r.asset.delete.mock.callCount(), 0);
  });

  it("takedown deletes the live prefix and files, withdraws open submissions, and tombstones the asset", async () => {
    const r = repos();
    r.submission.loadByAsset.mock.mockImplementationOnce(async () => ([{ id: "sub00000005", status: "pending" }]));
    await PublishHelper.remove(r, asset(), "copyright");
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/assets/song/asset000001");
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/pending/sub00000005");
    assert.equal(ContentLibraryHelper.removePrefix.mock.callCount(), 2);
    assertCalledWith(r.submission.update, "sub00000005", { status: "withdrawn" });
    assertCalledWith(r.assetFile.deleteByAsset, "asset000001");
    assertCalledWith(r.asset.update, "asset000001", { status: "removed", removedReason: "copyright" });
  });

  it("takedown of a song in the package layout deletes its package too, never the work's shared files", async () => {
    const r = repos([], [{ id: "lf1", name: `${FROZEN}/sources/tune.abc` }, { id: "lf2", name: "works/abide/sources/tune.mid" }]);
    await PublishHelper.remove(r, asset(), "copyright");
    assertCalledWith(ContentLibraryHelper.removePrefix, "commons/assets/song/asset000001");
    assertCalledWith(ContentLibraryHelper.removePrefix, `commons/${FROZEN}`);
    assert.equal(ContentLibraryHelper.removePrefix.mock.callCount(), 2);
  });
});

describe("PublishHelper.requestChanges", () => {
  beforeEach(() => clearAllMocks());

  it("returns the submission to draft with the note and leaves the proposed files in place", async () => {
    const r = repos([{ id: "pf1", name: "tune.abc", action: "add" }]);
    await PublishHelper.requestChanges(r, submission(), "admin000001", "bar 12 needs a chord");
    assertCalledWithArgs(r.submission.update, "sub00000001", { status: "draft", reviewedBy: "admin000001", reviewedAt: any(Date), reviewReason: "changes", reviewNote: "bar 12 needs a chord" });
    assert.equal(ContentLibraryHelper.removePrefix.mock.callCount(), 0);
    assert.equal(r.assetFile.deleteBySubmission.mock.callCount(), 0);
    assert.equal(r.assetFile.delete.mock.callCount(), 0);
    assert.equal(r.asset.delete.mock.callCount(), 0);
    assertCalledWithArgs(CommonsMailHelper.notifyChangesRequested, objectContaining({ id: "sub00000001" }), "bar 12 needs a chord");
  });
});

describe("PublishHelper.diffFields", () => {
  it("flattens generic + detail fields and reports only what changed", () => {
    const diff = PublishHelper.diffFields({ name: "A", license: "WC", detail: { bpm: 80, writer: "X" } }, { name: "B", license: "WC", detail: { bpm: 80, writer: "Y", songKey: "G" } });
    assert.deepEqual(diff, [
      { key: "name", from: "A", to: "B" },
      { key: "detail.writer", from: "X", to: "Y" },
      { key: "detail.songKey", from: undefined, to: "G" }
    ]);
  });
});

const manifestWritten = (): { files: SourceRow[] } => JSON.parse(asMock(ContentLibraryHelper.store).mock.calls.find((c) => c.arguments[0].endsWith("/sources/manifest.json")).arguments[2].toString());
const contributorsUpserted = (r: RepoMocks): Contributor[] => JSON.parse(r.song.upsert.mock.calls[0].arguments[0].contributors);

describe("PublishHelper.approve — sources manifest", () => {
  beforeEach(() => clearAllMocks());

  it("writes sources/manifest.json in the content repo's shape: one contributor row per uploaded file, none for generated files", async () => {
    const proposed = [{ id: "pf1", name: "tune.abc", action: "add", contentHash: "abc123", uploadedBy: "stranger0001" }];
    const r = repos(proposed, []);
    await PublishHelper.approve(r, { ...submission(), note: "transcribed from the 1912 hymnal" }, asset(), "admin000001");
    assert.ok((asMock(ContentLibraryHelper.store).mock.calls.map((c) => c.arguments[0])).includes(`commons/${PKG}/sources/manifest.json`));
    assert.deepEqual(manifestWritten(), {
      files: [
        {
          file: "tune.abc",
          url: null,
          acquired: new Date().toISOString().slice(0, 10),
          sha256: "abc123",
          licenseBasis: "contributor",
          original: true,
          submittedBy: "stranger0001",
          submission: "sub00000001",
          note: "transcribed from the 1912 hymnal"
        }
      ]
    });
  });

  it("files an attested master recording's grant under sources/grants/ and points the master's row at it, as tools/pack/build.py requires", async () => {
    const proposed = [{ id: "pf1", name: "master.wav", action: "add", contentHash: "wavhash", uploadedBy: "stranger0001" }];
    const r = repos(proposed, []);
    const sub = submission();
    sub.payload.detail = { ...sub.payload.detail, masterLicense: "CC-BY", recordingOwned: true };
    await PublishHelper.approve(r, sub, asset(), "admin000001");
    const grantCall = asMock(ContentLibraryHelper.store).mock.calls.find((c) => c.arguments[0] === `commons/${PKG}/sources/grants/recording-sub00000001.txt`).arguments;
    assert.ok((grantCall[2].toString()).includes("This recording is mine (or I have the owner's permission to share it)."));
    assert.ok((grantCall[2].toString()).includes("Granted by: Stranger Sam (ChurchApps user stranger0001)"));
    const grant = { license: "CC-BY", obtainedVia: "upload-form", evidence: "grants/recording-sub00000001.txt" };
    assertMatches(manifestWritten().files, [
      objectContaining({ file: "master/master.wav", sha256: "wavhash", submittedBy: "stranger0001", layer: "recording", ...grant }),
      objectContaining({ file: "grants/recording-sub00000001.txt", submittedBy: "stranger0001", layer: "grant", ...grant })
    ]);
  });

  it("files no grant for a master without the ownership attestation", async () => {
    const r = repos([{ id: "pf1", name: "master.wav", action: "add", contentHash: "wavhash", uploadedBy: "stranger0001" }], []);
    await PublishHelper.approve(r, submission(), asset(), "admin000001");
    assertMatches(manifestWritten().files, [not.objectContaining({ evidence: anything() })]);
  });

  it("keeps the frozen package folder, preserves harvested and earlier rows, replaces a re-uploaded file's row, and backfills an upload with no row", async () => {
    const previous: SourceRow = { file: "demoAudio.mp3", url: null, acquired: "2026-01-02", sha256: "oldhash", licenseBasis: "contributor", original: true, submittedBy: "owner000001", submission: "sub00000000", note: "first demo" };
    const harvested: SourceRow = { file: "hymnary.json", url: null, acquired: null, sha256: "h", licenseBasis: "hymnary", original: false, submittedBy: null, note: "Harvested hymnal counts" };
    const harvestedTune: SourceRow = { ...harvested, file: "tune.abc", sha256: "before the correction" };
    const seeded = { files: [previous, { ...previous, file: "sheetPdf.pdf", sha256: "stale" }, harvested, harvestedTune] };
    asMock(ContentLibraryHelper.readKey).mock.mockImplementation(async (key: string) => (key === `commons/${FROZEN}/sources/manifest.json` ? { buffer: Buffer.from(JSON.stringify(seeded)), contentType: "application/json" } : null));
    const live: AssetFile[] = [
      { id: "lf1", name: `${FROZEN}/sources/demoAudio.mp3`, contentHash: "oldhash", uploadedBy: "owner000001", createdAt: new Date("2026-01-02") },
      { id: "lf2", name: `${FROZEN}/sources/sheetPdf.pdf`, contentHash: "pdfhash", uploadedBy: "owner000001", createdAt: new Date("2026-02-03") },
      { id: "lf3", name: `${FROZEN}/masters/art.png`, contentHash: "arthash", uploadedBy: "owner000001", createdAt: new Date("2026-03-04T12:00:00Z") },
      { id: "lf4", name: `${FROZEN}/masters/song.json`, contentHash: "gen", uploadedBy: null },
      { id: "lf6", name: `${FROZEN}/sources/tune.abc`, contentHash: "after the correction", uploadedBy: null },
      { id: "lf5", name: "works/abide/sources/tune.mid", contentHash: "w", uploadedBy: null }
    ];
    const proposed = [{ id: "pf2", name: "sheetPdf.pdf", action: "replace", contentHash: "pdfhash", uploadedBy: "stranger0001" }];
    const r = repos(proposed, live);
    await PublishHelper.approve(r, { ...submission(), note: "cleaner scan" }, asset(), "admin000001");
    // the title changed to "New Name" but the folder is frozen: promotion, masters and manifest all land in it
    assertCalledWith(ContentLibraryHelper.promote, "commons/pending/sub00000001/sheetPdf.pdf", `commons/${FROZEN}/sources/sheetPdf.pdf`);
    assert.deepEqual(asMock(ContentLibraryHelper.store).mock.calls.map((c) => c.arguments[0]).sort(), [`commons/${FROZEN}/masters/lyrics.chordpro`, `commons/${FROZEN}/masters/song.json`, `commons/${FROZEN}/sources/manifest.json`]);
    const rows = manifestWritten().files;
    assert.deepEqual(rows.find((s) => s.file === "demoAudio.mp3"), previous);
    assert.deepEqual(rows.find((s) => s.file === "hymnary.json"), harvested);
    // a harvested file rewritten since keeps its provenance and takes the live hash, or the publish job refuses it
    assert.deepEqual(rows.find((s) => s.file === "tune.abc"), { ...harvestedTune, sha256: "after the correction" });
    assertObjectContains(rows.find((s) => s.file === "sheetPdf.pdf"), { sha256: "pdfhash", submission: "sub00000001", submittedBy: "stranger0001", note: "cleaner scan" });
    assert.deepEqual(rows.find((s) => s.file === "masters/art.png"), { file: "masters/art.png", url: null, acquired: "2026-03-04", sha256: "arthash", licenseBasis: "contributor", original: true, submittedBy: "owner000001", submission: null, note: null });
    assert.equal(rows.some((s) => s.file.endsWith("song.json") || s.file.endsWith("tune.mid")), false);
    // jest mockReset: a fresh mock in place of the old one
    ContentLibraryHelper.readKey = mock.fn(async (): Promise<null> => null);
  });

  it("reads a pre-cut-over song's root manifest.json from the legacy folder and carries its rows into sources/manifest.json", async () => {
    const legacyRow: SourceRow = { file: "sources/demoAudio.mp3", url: null, acquired: "2026-01-02", sha256: "oldhash", licenseBasis: "contributor", original: true, submittedBy: "owner000001", submission: "sub00000000", note: "first demo" };
    asMock(ContentLibraryHelper.readKey).mock.mockImplementation(async (key: string) => (key === `${LEGACY}/manifest.json` ? { buffer: Buffer.from(JSON.stringify({ id: "asset000001", files: [{ name: "sources/demoAudio.mp3", role: "demoAudio" }], sources: [legacyRow] })), contentType: "application/json" } : null));
    const live = [{ id: "lf1", name: "sources/demoAudio.mp3", contentHash: "oldhash", uploadedBy: "owner000001", createdAt: new Date("2026-01-02") }];
    const r = repos([], live);
    await PublishHelper.approve(r, submission(), asset(), "admin000001");
    assertCalledWith(ContentLibraryHelper.readKey, `${LEGACY}/manifest.json`);
    assert.deepEqual(manifestWritten(), { files: [{ ...legacyRow, file: "demoAudio.mp3" }] });
    // jest mockReset: a fresh mock in place of the old one
    ContentLibraryHelper.readKey = mock.fn(async (): Promise<null> => null);
  });
});

describe("PublishHelper.approve — contributors", () => {
  beforeEach(() => clearAllMocks());

  it("appends the submitter with the type label and keeps earlier credits", async () => {
    const r = repos();
    r.song.loadSatellite.mock.mockImplementationOnce(async () => ({ assetId: "asset000001", hymnalCount: 3, contributors: JSON.stringify([{ name: "Owner", what: "new song", submissionId: "sub00000000", at: "2026-01-01T00:00:00.000Z" }]) }));
    await PublishHelper.approve(r, { ...submission(), type: "correction" }, asset(), "admin000001");
    const rows = contributorsUpserted(r);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { name: "Owner", what: "new song", submissionId: "sub00000000", at: "2026-01-01T00:00:00.000Z" });
    assertObjectContains(rows[1], { name: "Stranger Sam", what: "correction", submissionId: "sub00000001" });
    assert.ok(new Date(rows[1].at).getTime() > 0);
  });

  it("dedupes by submission on an approve retry and credits a named translator alongside the submitter", async () => {
    const r = repos();
    r.song.loadSatellite.mock.mockImplementationOnce(async () => ({ assetId: "asset000001", contributors: JSON.stringify([{ name: "Stranger Sam", what: "translation", submissionId: "sub00000001", at: "2026-05-05T00:00:00.000Z" }]) }));
    const sub = { ...submission(), type: "translation", payload: { ...submission().payload, detail: { writer: "Anon", chordPro: "[C]x", translator: "Ana Lopez", parentSongId: "asset000009" } } };
    await PublishHelper.approve(r, sub, asset(), "admin000001");
    const rows = contributorsUpserted(r);
    assert.deepEqual(rows.map((c) => [c.name, c.what]), [["Stranger Sam", "translation"], ["Ana Lopez", "translator"]]);
  });

  it("labels the other types and survives an unreadable contributors column", async () => {
    for (const [type, what] of [["new", "new song"], ["arrangement", "arrangement"], ["additionalFile", "additional file"]]) {
      clearAllMocks();
      const r = repos();
      r.song.loadSatellite.mock.mockImplementationOnce(async () => ({ assetId: "asset000001", contributors: "not json" }));
      await PublishHelper.approve(r, { ...submission(), type }, asset(), "admin000001");
      assertMatches(contributorsUpserted(r), [objectContaining({ name: "Stranger Sam", what })]);
    }
  });
});

describe("PublishHelper.approve — removal", () => {
  beforeEach(() => clearAllMocks());

  it("unpublishes the asset, keeps files, satellite and history, and approves the submission without touching fields", async () => {
    const r = repos();
    const a = asset();
    await PublishHelper.approve(r, { ...submission(), type: "removal", payload: { type: "removal" } }, a, "admin000001", "as requested");
    assert.equal(r.asset.update.mock.callCount(), 1);
    assertCalledWithArgs(r.asset.update, "asset000001", objectContaining({ status: "unpublished", removedReason: "publisher", unpublishedAt: any(Date) }));
    assert.equal(r.song.upsert.mock.callCount(), 0);
    assert.equal(ContentLibraryHelper.promote.mock.callCount(), 0);
    assert.equal(ContentLibraryHelper.store.mock.callCount(), 0);
    assert.equal(r.assetFile.deleteByAsset.mock.callCount(), 0);
    assert.equal(r.asset.delete.mock.callCount(), 0);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ status: "approved", reviewedBy: "admin000001", reviewNote: "as requested", filesChanged: [] }));
    assertCalledWithArgs(CommonsMailHelper.notifyApproved, objectContaining({ id: "sub00000001", type: "removal" }), "asset000001");
  });

  it("leaves an already unpublished asset alone", async () => {
    const r = repos();
    await PublishHelper.approve(r, { ...submission(), type: "removal" }, { ...asset(), status: "unpublished" }, "admin000001");
    assert.equal(r.asset.update.mock.callCount(), 0);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ status: "approved" }));
  });
});

describe("PublishHelper.syncOutput", () => {
  const DIR = "songs/en/new-song-asset000001";
  beforeEach(() => clearAllMocks());

  it("registers the generated files the job pushed, drops rows for files it no longer builds, and fills the score and sing time", async () => {
    const live = [
      { id: "lf1", name: `${DIR}/song.json` },
      { id: "lf2", name: `${DIR}/output/audio/Old-Title-G-80.00bpm.zip` },
      // a translation's inherited score sits in the parent's package and is not this song's to prune
      { id: "lf3", name: "songs/en/parent-parent00001/output/composition/score.mid" }
    ];
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([
      `commons/${DIR}/output/composition/slides.json`,
      `commons/${DIR}/output/composition/score.musicxml`,
      `commons/${DIR}/output/composition/duration.json`,
      `commons/${DIR}/output/composition/LICENSE.txt`,
      `commons/${DIR}/output/composition.zip`
    ]));
    asMock(ContentLibraryHelper.readKey).mock.mockImplementationOnce(async () => ({ buffer: Buffer.from('{"seconds": 133.6}'), contentType: "application/json" }));
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => live), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn(async () => {}) },
      song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", confidence: "chart-only", hasChords: true })), update: mock.fn(async () => {}) }
    });
    assert.deepEqual(await PublishHelper.syncOutput(r, "asset000001"), { added: 4, removed: 1 });
    assertCalledWith(ContentLibraryHelper.listLiveKeys, `commons/${DIR}/output`);
    assert.deepEqual(r.assetFile.create.mock.calls.map((c) => c.arguments[0].name), [`${DIR}/output/composition/slides.json`, `${DIR}/output/composition/score.musicxml`, `${DIR}/output/composition/duration.json`, `${DIR}/output/composition.zip`]);
    assertCalledWith(r.assetFile.delete, "lf2");
    assert.equal(r.assetFile.delete.mock.callCount(), 1);
    // no sources/tune.abc: the score was transcribed from the recording
    assertCalledWith(r.song.update, "asset000001", { scoreSource: "midi", confidence: "generated-from-midi", singTimeSeconds: 134 });
  });

  it("emails at approve when the song already has a build (an edit of a finished song)", async () => {
    const built = "songs/en/new-name-asset000001";
    const r = repos([{ id: "pf1", name: "tune.abc", action: "add" }], [{ id: "lf1", name: `${built}/song.json` }, { id: "lf2", name: `${built}/output/composition/slides.json` }]);
    await PublishHelper.approve(r, submission(), asset(), "admin000001");
    assertCalledWithArgs(CommonsMailHelper.notifyApproved, objectContaining({ id: "sub00000001" }), "asset000001", []);
  });

  it("sends the held approval email when a song's first build is registered, with what the reviewer declined", async () => {
    const DIR5 = "songs/en/new-song-asset000001";
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR5}/output/composition/slides.json`]));
    const approved = { id: "sub00000001", filesChanged: [{ name: "sheetPdf.pdf", action: "declined", reason: "blurry" }] };
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR5}/song.json` }]), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn() },
      submission: { loadHistory: mock.fn(async () => [{ id: "sub00000000" }, approved]) },
      song: { loadSatellite: mock.fn(async (): Promise<Song | undefined> => undefined) }
    });
    await PublishHelper.syncOutput(r, "asset000001");
    assertCalledWith(CommonsMailHelper.notifyApproved, approved, "asset000001", [{ name: "sheetPdf.pdf", reason: "blurry" }]);
    // a later sync of the same build sends nothing
    asMock(CommonsMailHelper.notifyApproved).mock.resetCalls();
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR5}/output/composition/slides.json`]));
    Object.assign(r.assetFile, { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR5}/song.json` }, { id: "lf2", name: `${DIR5}/output/composition/slides.json` }]) });
    await PublishHelper.syncOutput(r, "asset000001");
    assert.equal(CommonsMailHelper.notifyApproved.mock.callCount(), 0);
  });

  it("registers the lyric timings the job aligned to the recording, so Lead Worship waits out the intro", async () => {
    const DIR4 = "songs/en/new-song-asset000001";
    onceEach(ContentLibraryHelper.listLiveKeys, async () => [`commons/${DIR4}/output/composition/slides.json`], async () => [`commons/${DIR4}/sources/timing.json`]);
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR4}/song.json` }]), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn() },
      submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => []) },
      song: { loadSatellite: mock.fn(async (): Promise<Song | undefined> => undefined) }
    });
    assert.deepEqual(await PublishHelper.syncOutput(r, "asset000001"), { added: 2, removed: 0 });
    assertCalledWith(ContentLibraryHelper.listLiveKeys, `commons/${DIR4}/sources/timing.json`);
    assertCalledWith(r.assetFile.create, { assetId: "asset000001", name: `${DIR4}/sources/timing.json`, action: "add" });
  });

  it("replaces an estimated sing time with the recording's measured length, but never with another estimate", async () => {
    const DIR6 = "songs/en/new-song-asset000001";
    const run = async (duration: object, singTimeSeconds: number) => {
      asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR6}/output/composition/duration.json`]));
      asMock(ContentLibraryHelper.readKey).mock.mockImplementationOnce(async () => ({ buffer: Buffer.from(JSON.stringify(duration)), contentType: "application/json" }));
      const r = syncRepos({
        assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR6}/song.json` }, { id: "lf2", name: `${DIR6}/output/composition/duration.json` }]), create: mock.fn(), delete: mock.fn() },
        submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => []) },
        song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", scoreSource: "abc", singTimeSeconds })), update: mock.fn(async () => {}) }
      });
      await PublishHelper.syncOutput(r, "asset000001");
      return r.song.update;
    };
    assertCalledWith(await run({ seconds: 272.064, basis: "timing.json" }, 61), "asset000001", { singTimeSeconds: 272 });
    assert.equal((await run({ seconds: 70, basis: "estimate: 28 lines × 4 beats @ 96 bpm" }, 61)).mock.callCount(), 0);
  });

  it("re-estimates the sing time after an edit of the words, unless the length was measured", async () => {
    const DIR8 = "songs/en/new-song-asset000001";
    const run = async (words: string[], extra: AssetFile[] = []) => {
      asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR8}/output/composition/duration.json`]));
      asMock(ContentLibraryHelper.readKey).mock.mockImplementationOnce(async () => ({ buffer: Buffer.from(JSON.stringify({ seconds: 137, basis: "estimate: 4 stanzas" })), contentType: "application/json" }));
      const r = syncRepos({
        assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR8}/song.json` }, { id: "lf2", name: `${DIR8}/output/composition/duration.json` }, ...extra]), create: mock.fn(), delete: mock.fn() },
        submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => words.map((chordPro) => ({ payload: { detail: { chordPro } } }))) },
        song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", scoreSource: "abc", singTimeSeconds: 9, bpm: 84, songKey: "G" })), update: mock.fn(async () => {}) }
      });
      await PublishHelper.syncOutput(r, "asset000001");
      return r.song.update;
    };
    assertCalledWith(await run(["one verse", "four verses"]), "asset000001", { singTimeSeconds: 137 });
    assert.equal((await run(["same", "same"])).mock.callCount(), 0);
    assert.equal((await run(["one verse", "four verses"], [{ id: "lf3", name: `${DIR8}/sources/master/master.mp3` }])).mock.callCount(), 0);
  });

  it("fills a blank bpm from the tempo the pack read off the recording, and never overwrites one", async () => {
    const DIR7 = "songs/en/new-song-asset000001";
    const run = async (bpm: number | null) => {
      asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR7}/output/composition/slides.json`]));
      // only read when the row has a blank to fill
      if (bpm === null) asMock(ContentLibraryHelper.readKey).mock.mockImplementationOnce(async () => ({ buffer: Buffer.from(JSON.stringify({ bpm: 129, key: "E" })), contentType: "application/json" }));
      const r = syncRepos({
        assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR7}/song.json` }, { id: "lf2", name: `${DIR7}/output/composition/slides.json` }]), create: mock.fn(), delete: mock.fn() },
        song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", scoreSource: "abc", singTimeSeconds: 300, bpm, songKey: "E" })), update: mock.fn(async () => {}) }
      });
      await PublishHelper.syncOutput(r, "asset000001");
      return r.song.update;
    };
    assertCalledWith(await run(null), "asset000001", { bpm: 129 });
    assert.equal((await run(90)).mock.callCount(), 0);
  });

  it("calls a score built beside a tune.abc an abc score", async () => {
    const DIR3 = "songs/en/new-song-asset000001";
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR3}/output/composition/score.musicxml`]));
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR3}/song.json` }, { id: "lf2", name: `${DIR3}/sources/tune.abc` }]), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn() },
      submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => []) },
      song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", confidence: "chart-only", hasChords: true, singTimeSeconds: 90 })), update: mock.fn(async () => {}) }
    });
    await PublishHelper.syncOutput(r, "asset000001");
    assertCalledWith(r.song.update, "asset000001", { scoreSource: "abc", confidence: "score" });
  });

  it("keeps a score built from a machine-drafted tune.abc unchecked", async () => {
    const DIR8 = "songs/en/new-song-asset000001";
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR8}/output/composition/score.musicxml`]));
    const manifest = { files: [{ file: "tune.abc", obtainedVia: "generated" }] };
    asMock(ContentLibraryHelper.readKey).mock.mockImplementationOnce(async () => ({ buffer: Buffer.from(JSON.stringify(manifest)), contentType: "application/json" }));
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR8}/song.json` }, { id: "lf2", name: `${DIR8}/sources/tune.abc` }]), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn() },
      submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => []) },
      song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", confidence: "chart-only", hasChords: true, singTimeSeconds: 90 })), update: mock.fn(async () => {}) }
    });
    await PublishHelper.syncOutput(r, "asset000001");
    assertCalledWith(r.song.update, "asset000001", { scoreSource: "midi", confidence: "generated-from-midi" });
    assertCalledWith(ContentLibraryHelper.readKey, `commons/${DIR8}/sources/manifest.json`);
  });

  it("registers the sheet music drawn from an uploaded score, and calls it the writer's own", async () => {
    const DIR9 = "songs/en/new-song-asset000001";
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => ([`commons/${DIR9}/output/composition/score.musicxml`, `commons/${DIR9}/output/composition/tune.abc`]));
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR9}/song.json` }, { id: "lf2", name: `${DIR9}/sources/score.mxl` }]), create: mock.fn(async (f: AssetFile) => f), delete: mock.fn() },
      submission: { loadHistory: mock.fn(async (): Promise<Submission[]> => []) },
      song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", confidence: "chart-only", hasChords: true, singTimeSeconds: 90 })), update: mock.fn(async () => {}) }
    });
    assert.deepEqual(await PublishHelper.syncOutput(r, "asset000001"), { added: 2, removed: 0 });
    assertCalledWith(r.assetFile.create, { assetId: "asset000001", name: `${DIR9}/output/composition/tune.abc`, action: "add" });
    assertCalledWith(r.song.update, "asset000001", { scoreSource: "master", confidence: "score" });
  });

  it("drops no rows when the package's output/ lists empty (a takedown, not a retired build)", async () => {
    const DIR2 = "songs/ru/x-asset000001";
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ id: "lf1", name: `${DIR2}/song.json` }, { id: "lf2", name: `${DIR2}/output/composition.zip` }]), create: mock.fn(), delete: mock.fn() },
      song: { loadSatellite: mock.fn(async (): Promise<Song | undefined> => undefined) }
    });
    assert.deepEqual(await PublishHelper.syncOutput(r, "asset000001"), { added: 0, removed: 0 });
    assert.equal(r.assetFile.delete.mock.callCount(), 0);
  });

  it("keeps registered output if the only file listed is source timing", async () => {
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => []);
    asMock(ContentLibraryHelper.listLiveKeys).mock.mockImplementationOnce(async () => [`commons/${DIR}/sources/timing.json`]);
    const r = syncRepos({
      assetFile: { loadLive: mock.fn(async () => [{ name: `${DIR}/song.json` }, { id: "pdf", name: `${DIR}/output/composition/chart.pdf` }]), create: mock.fn(), delete: mock.fn() },
      song: { loadSatellite: mock.fn(async (): Promise<Song | undefined> => undefined) }
    });
    assert.deepEqual(await PublishHelper.syncOutput(r, "asset000001"), { added: 1, removed: 0 });
    assert.equal(r.assetFile.delete.mock.callCount(), 0);
  });

  it("skips a song with no package of its own or a pre-2026-09 one", async () => {
    const r = syncRepos({ assetFile: { loadLive: mock.fn(async () => [{ name: "songs/en/parent-parent00001/song.json" }]) } });
    assert.equal(await PublishHelper.syncOutput(r, "asset000001"), null);
    Object.assign(r.assetFile, { loadLive: mock.fn(async () => [{ name: "songs/en/wc-license/old-asset000001/masters/song.json" }]) });
    assert.equal(await PublishHelper.syncOutput(r, "asset000001"), null);
    assert.equal(ContentLibraryHelper.listLiveKeys.mock.callCount(), 0);
  });
});

describe("PublishHelper — a reviewer's correction to a catalog import", () => {
  beforeEach(() => clearAllMocks());
  // seeded from the content repo: no publisher, published on its "Imported" record, under a writer's grant
  const imported = (): Asset => ({ id: "asset000001", assetType: "song", name: "God Cares For You", tags: "Praise", language: "English", license: "larry-holder", status: "published", publishedAt: new Date("2026-09-15"), publishedSubmissionId: "subimport01" });
  const importRecord = { id: "subimport01", note: "Imported", status: "approved", submittedBy: "seed", payload: { name: "God Cares For You", tags: "Praise", license: "larry-holder", detail: { writer: "Larry Holder", chordPro: "GodÂ’s care (stale import)" } } };
  const row = { id: "asset000001", title: "God Cares For You", writer: "Larry Holder", licenseVersion: "permissions", chordPro: "Verse 1\nA Musical For Young Voices", scripture: "Matthew 6:25-34", bpm: 80, timeSignature: "4/4", year: 1997, proAnswer: "no" };

  it("edits from the live rows, not the seed's import record", async () => {
    const r = repos();
    r.submission.loadById.mock.mockImplementationOnce(async () => (importRecord));
    r.song.loadById.mock.mockImplementationOnce(async () => (row));
    const base = await PublishHelper.editablePayload(r, imported());
    // toMatchObject is recursive: detail is a subset too
    assertMatches(base, objectContaining({ name: "God Cares For You", tags: "Praise", license: "larry-holder", licenseVersion: "permissions", detail: objectContaining({ writer: "Larry Holder", chordPro: "Verse 1\nA Musical For Young Voices", scripture: "Matthew 6:25-34", bpm: 80, year: 1997 }) }));
    assert.ok(!JSON.stringify(base).includes("stale import"));
    // a reviewed submission is a person's version of the song and stays the base
    const reviewed = { ...importRecord, note: "fixed the chorus", reviewedBy: "admin000001", payload: { name: "Reviewed", license: "WC" } };
    r.submission.loadById.mock.mockImplementationOnce(async () => (reviewed));
    assert.deepEqual(await PublishHelper.editablePayload(r, imported()), reviewed.payload);
  });

  it("approving keeps the writer's credit, applies the new themes and credits the reviewer only as an editor", async () => {
    const r = repos();
    r.author.loadIdByName.mock.mockImplementation(async () => ("author00001"));
    asMock(NamesHelper.userNames).mock.mockImplementationOnce(async () => ({ admin000001: "Michael Reviewer" }));
    const payload = { name: "God Cares For You", tags: "praise, provision ,  trust", license: "larry-holder", licenseVersion: "permissions", detail: { writer: "Larry Holder", chordPro: "Verse 1\n[G]God cares for you", certified: true } };
    const sub = { id: "sub00000001", assetId: "asset000001", submittedBy: "admin000001", status: "pending", type: "correction", note: "real lyrics and chords", payload };
    // the reviewer approves their own submission
    await PublishHelper.approve(r, sub, imported(), "admin000001", "ok");

    assertCalledWithArgs(r.asset.update, "asset000001", objectContaining({ tags: "Praise, Provision, Trust", license: "larry-holder" }));
    assertCalledWith(r.author.findOrCreate, "Larry Holder");
    assert.equal(r.author.findOrCreate.mock.callCount(), 1);
    assert.equal(r.author.update.mock.callCount(), 0); // the writer's author row is never claimed by the reviewer
    const song = r.song.upsert.mock.calls[0].arguments[0];
    assertObjectContains(song, { authorId: "author00001", writerCredit: null, licenseVersion: "permissions", chordPro: "Verse 1\n[G]God cares for you" });
    assertObjectContains(JSON.parse(song.rights).text, { license: "larry-holder", holder: "Larry Holder" });
    assertMatches(JSON.parse(song.contributors), [objectContaining({ name: "Michael Reviewer", what: "correction" })]);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ status: "approved", reviewedBy: "admin000001" }));
    // nothing on the asset names the reviewer as its publisher
    for (const [, fields] of r.asset.update.mock.calls.map((c) => c.arguments)) assert.ok(!("publisherUserId" in fields));
  });
});
