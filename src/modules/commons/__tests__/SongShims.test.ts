import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { any, anything, asMock, assertCalledWithArgs, assertLastCalledWith, clearMocksIn, objectContaining } from "./matchers.js";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import type express from "express";
import type { Actor } from "../helpers/index.js";
import type { Asset, AssetFile, SongView, SubmissionPayload } from "../models/index.js";
import type { Repos } from "../repositories/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../controllers/CommonsBaseController.js", {
  exports: {
    CommonsBaseController: class {
      declare actionWrapper: ActionWrapper;
      json(obj: unknown, status: number) { return { obj, status }; }
      actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
      // stands in for BaseController.actionWrapperAuth; the real one is covered in BaseControllerAuth.test.ts
      actionWrapperAuth(req: express.Request, res: express.Response, fn: (au: ShimUser) => Promise<unknown>) {
        return this.actionWrapper(req, res, async (au: ShimUser) => (au?.id ? fn(au) : this.json({ errors: ["Sign in required"] }, 401)));
      }
    }
  }
});
// jest.requireActual: the real parseContributors, loaded after the mocks above.
const { parseContributors } = await import("../helpers/ContributorsHelper.js");
mock.module("../helpers/index.js", {
  exports: {
  // imported by the code under test but unused here (Jest gave undefined)
    DuplicateHelper: undefined,
    ChordProHelper: { slug: (t: string) => t, toCho: () => "cho", toLyrics: () => "txt" },
    ContentLibraryHelper: { fileUrls: () => ({}) },
    parseContributors,
    recordAssetDownload: mock.fn(async () => 7),
    PublishHelper: { discardProposed: mock.fn(async () => {}) },
    // the real one reads Environment; here a reviewer is whoever passes the server-admin check
    ReviewerHelper: { canReview: (au: ShimUser) => !!au?.id && au.checkAccess() },
    isServerAdmin: mock.fn(async () => false),
    SubmissionHelper: {
      createDraft: mock.fn(async (_r: Repos, _au: Actor, body: { assetId?: string; payload?: SubmissionPayload }) => ({ ok: true, value: { submission: { id: "sub00000001", status: "draft" }, asset: { id: body.assetId || "asset000001", assetType: "song", name: body.payload?.name } } })),
      storeInline: mock.fn(async () => ({ ok: true, value: {} })),
      submit: mock.fn(async () => ({ ok: true, value: { status: "pending" } }))
    }
  }
});

const { CommonsSongController } = await import("../controllers/CommonsSongController.js");
const helpers = await import("../helpers/index.js");
const { PublishHelper, SubmissionHelper } = helpers;
const clearAllMocks = () => clearMocksIn(helpers);

type ShimUser = { id?: string; churchId?: string; checkAccess: () => boolean };
type ActionWrapper = (req: express.Request, res: express.Response, action: (au: ShimUser) => Promise<unknown>) => Promise<unknown>;
type JsonOut = { obj: unknown; status: number };
type Row = Record<string, unknown>;
const req = (r: Partial<express.Request>) => r as express.Request;
const res = { set: () => res } as unknown as express.Response;

function songController(signedIn = true) {
  const repos = {
    asset: { loadPublished: mock.fn(async (id: string): Promise<Asset> => ({ id, assetType: "song", status: "published" })), delete: mock.fn(async () => {}), isPublisher: mock.fn(async (a: Asset, u?: string) => !!u && a?.publisherUserId === u), loadPublisherIds: mock.fn(async (a: Asset) => [a?.publisherUserId].filter(Boolean)) },
    submission: { delete: mock.fn(async () => {}) },
    assetFile: { deleteBySubmission: mock.fn(async () => {}), loadLiveMany: mock.fn(async () => ({})), loadLive: mock.fn(async (): Promise<AssetFile[]> => []) },
    rating: { setSaved: mock.fn(async () => {}) },
    song: {
      loadById: mock.fn(async (): Promise<SongView> => ({ id: "asset000009", title: "Old Hymn", writer: "Anon", chordPro: "[C]x", license: "PD", language: "English", status: "published", rank: 71, qualityScore: 88, qualityDetail: "{}", proAnswer: "no", contributors: JSON.stringify([{ name: "Ada", what: "new song", submissionId: "sub00000000", at: "2026-01-01T00:00:00.000Z" }]) })),
      loadPublishedSummaries: mock.fn(async () => [{ id: "asset000009", title: "Old Hymn", rank: 71, qualityScore: 88 }]),
      loadBySubmitter: mock.fn(async () => [{ id: "asset000009", title: "Old Hymn", rank: 71, qualityScore: 88 }]),
      loadSaved: mock.fn(async () => [{ id: "asset000009", title: "Old Hymn", rank: 71, qualityScore: 88 }])
    }
  };
  const au: ShimUser = signedIn ? { id: "user0000001", churchId: "church00001", checkAccess: () => false } : { checkAccess: () => false };
  const controller = new CommonsSongController();
  const actionWrapper: ActionWrapper = (_req, _res, action) => action(au);
  Object.assign(controller, { repos, actionWrapper, json: (obj: unknown, status: number) => ({ obj, status }) });
  return { controller, repos };
}

describe("legacy song shims", () => {
  beforeEach(() => clearAllMocks());

  it("POST /songs becomes draft → inline files → submit and answers with the asset id", async () => {
    const { controller } = songController();
    const body = { title: "New Hymn", writer: "W", songKey: "G", chordPro: "Verse 1\n[G]Sing", certified: true, license: "PD", recordingOwned: true, files: { demoAudio: { name: "demo.wav", contentType: "audio/wav", base64: Buffer.from("RIFF").toString("base64") } } };
    const result = await controller.submit(req({ body }), res);
    assertCalledWithArgs(SubmissionHelper.createDraft, anything(), objectContaining({ id: "user0000001" }), objectContaining({ assetType: "song", payload: objectContaining({ name: "New Hymn", license: "PD", detail: objectContaining({ writer: "W", certified: true, recordingOwned: true }) }) }));
    assertCalledWithArgs(SubmissionHelper.storeInline, anything(), anything(), anything(), "demoAudio.wav", "audio/wav", any(Buffer), "user0000001");
    assert.notEqual(SubmissionHelper.submit.mock.callCount(), 0);
    assert.deepEqual(result, { id: "asset000001", submissionId: "sub00000001", title: "New Hymn", status: "pending" });
  });

  it("POST /songs passes the chosen license through unchanged so the registry, not the shim, decides what is uploadable", async () => {
    const { controller } = songController();
    for (const license of ["CC-BY", "CC-BY-NC"]) {
      await controller.submit(req({ body: { title: "CC Hymn", writer: "W", chordPro: "[G]x", certified: true, license } }), res);
      assertLastCalledWith(SubmissionHelper.createDraft, anything(), anything(), objectContaining({ payload: objectContaining({ license }) }));
    }
    await controller.submit(req({ body: { title: "Default", writer: "W", chordPro: "[G]x", certified: true } }), res);
    assertLastCalledWith(SubmissionHelper.createDraft, anything(), anything(), objectContaining({ payload: objectContaining({ license: "WC" }) }));
  });

  it("POST /songs cleans up the draft and asset when submit is refused", async () => {
    asMock(SubmissionHelper.submit).mock.mockImplementationOnce(async () => ({ ok: false, status: 400, error: "recordingOwned confirmation is required" }));
    const { controller, repos } = songController();
    const result = (await controller.submit(req({ body: { title: "x", chordPro: "y", certified: true } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assertCalledWithArgs(PublishHelper.discardProposed, repos, objectContaining({ id: "sub00000001" }), objectContaining({ id: "asset000001" }), true);
  });

  it("POST /songs discards the draft, asset and stored files when an inline file is refused", async () => {
    asMock(SubmissionHelper.storeInline).mock.mockImplementationOnce(async () => ({ ok: false, status: 400, error: "sheetPdf.exe is not accepted" }));
    const { controller, repos } = songController();
    const result = (await controller.submit(req({ body: { title: "x", chordPro: "y", certified: true, files: { sheetPdf: { name: "a.exe", base64: "AA==", contentType: "x" } } } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assertCalledWithArgs(PublishHelper.discardProposed, repos, objectContaining({ id: "sub00000001" }), objectContaining({ id: "asset000001" }), true);
    assert.equal(SubmissionHelper.submit.mock.callCount(), 0);
  });

  it("POST /songs/:id/abc becomes a modification submission carrying tune.abc", async () => {
    const { controller } = songController();
    const result = await controller.submitAbc(req({ params: { id: "asset000009" }, body: { abc: "X:1\nK:C\nCDEF|" } }), res);
    assertCalledWithArgs(SubmissionHelper.createDraft, anything(), anything(), objectContaining({ assetId: "asset000009", note: "ABC transcription of the tune", payload: objectContaining({ name: "Old Hymn", type: "additionalFile" }) }));
    assertCalledWithArgs(SubmissionHelper.storeInline, anything(), anything(), anything(), "tune.abc", "text/plain; charset=utf-8", any(Buffer), "user0000001");
    assert.deepEqual(result, { id: "sub00000001", status: "pending" });
  });

  it("POST /songs/:id/abc is refused before any draft when the license keeps changes with the writer", async () => {
    const { controller, repos } = songController();
    repos.asset.loadPublished.mock.mockImplementationOnce(async () => ({ id: "asset000009", assetType: "song", status: "published", license: "larry-holder", publisherUserId: "writer00001" }));
    const result = (await controller.submitAbc(req({ params: { id: "asset000009" }, body: { abc: "X:1\nK:C\nCDEF|" } }), res)) as JsonOut;
    assert.deepEqual(result, { obj: { errors: ["This song's license keeps all changes with the writer, so it does not accept proposed edits"] }, status: 403 });
    assert.equal(SubmissionHelper.createDraft.mock.callCount(), 0);
    // the writer may still add their own transcription
    repos.asset.loadPublished.mock.mockImplementationOnce(async () => ({ id: "asset000009", assetType: "song", status: "published", license: "larry-holder", publisherUserId: "user0000001" }));
    assert.deepEqual(await controller.submitAbc(req({ params: { id: "asset000009" }, body: { abc: "X:1\nK:C\nCDEF|" } }), res), { id: "sub00000001", status: "pending" });
  });

  it("POST /songs/:id/abc takes a reviewer's transcription on a song closed to community edits, carrying the license version", async () => {
    const { controller, repos } = songController();
    const actionWrapper: ActionWrapper = (_req, _res, action) => action({ id: "admin000001", checkAccess: () => true });
    Object.assign(controller, { actionWrapper });
    repos.asset.loadPublished.mock.mockImplementationOnce(async () => ({ id: "asset000009", assetType: "song", status: "published", license: "larry-holder", publisherUserId: null }));
    repos.song.loadById.mock.mockImplementationOnce(async () => ({ id: "asset000009", title: "God Cares For You", writer: "Larry Holder", license: "larry-holder", licenseVersion: "permissions", status: "published" }));
    assert.deepEqual(await controller.submitAbc(req({ params: { id: "asset000009" }, body: { abc: "X:1" } }), res), { id: "sub00000001", status: "pending" });
    assertCalledWithArgs(SubmissionHelper.createDraft, anything(), anything(), objectContaining({ payload: objectContaining({ license: "larry-holder", licenseVersion: "permissions" }) }));
    assertCalledWithArgs(SubmissionHelper.submit, anything(), anything(), anything(), { byReviewer: true });
  });

  it("library toggles write the saved flag on the caller's rating row", async () => {
    const { controller, repos } = songController();
    assert.deepEqual(await controller.addToLibrary(req({ params: { id: "asset000009" } }), res), { inLibrary: true });
    assert.deepEqual(await controller.removeFromLibrary(req({ params: { id: "asset000009" } }), res), { inLibrary: false });
    assertCalledWith(repos.rating.setSaved, "asset000009", "user0000001", true);
    assertCalledWith(repos.rating.setSaved, "asset000009", "user0000001", false);
  });

  it("the public list, mine and library payloads carry rank and never qualityScore", async () => {
    const { controller } = songController();
    const payloads = [await controller.getAll(req({}), res), await controller.mine(req({}), res), await controller.library(req({}), res)] as Row[][];
    for (const rows of payloads) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].rank, 71);
      assert.ok(!("qualityScore" in rows[0]));
    }
  });

  it("GET /songs/:id carries rank and strips the reviewer-only fields", async () => {
    const { controller } = songController();
    const song = (await controller.get(req({ params: { id: "asset000009" } }), res)) as Row;
    assert.equal(song.rank, 71);
    assert.deepEqual(song.contributors, [{ name: "Ada", what: "new song", submissionId: "sub00000000", at: "2026-01-01T00:00:00.000Z" }]);
    assert.ok(!("qualityScore" in song));
    assert.ok(!("qualityDetail" in song));
    assert.ok(!("proAnswer" in song));
  });

  it("every shim requires a signed-in user", async () => {
    const { controller } = songController(false);
    assert.equal((await controller.submit(req({ body: {} }), res) as JsonOut).status, 401);
    assert.equal((await controller.submitAbc(req({ params: { id: "x" }, body: {} }), res) as JsonOut).status, 401);
    assert.equal((await controller.addToLibrary(req({ params: { id: "x" } }), res) as JsonOut).status, 401);
  });
});
