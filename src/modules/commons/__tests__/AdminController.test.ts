import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { anything, arrayContaining, asMock, assertCalledWithArgs, assertMatches, clearMocksIn, objectContaining } from "./matchers.js";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { AssetDetailField } from "@churchapps/helpers";
import type { Asset, AssetFile, Author, Contributor, Report, Song, SongView, Submission } from "../models/index.js";
import type { QueueRow } from "../repositories/SubmissionRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const mauticExports = { CommonsMauticHelper: { tagUser: mock.fn(async () => {}), afterSave: mock.fn(async () => {}), afterSubmit: mock.fn(async () => {}), syncWriter: mock.fn(async () => {}) } };
mock.module("../helpers/CommonsMauticHelper.js", { exports: mauticExports });
mock.module("../controllers/CommonsBaseController.js", { exports: { CommonsBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const mockEnv = { worshipCommonsRoot: "http://localhost:3104", commonsMusicEditors: "" };
mock.module("../../../shared/helpers/index.js", {
  exports: {
    Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } },
    Environment: mockEnv
  }
});
const notifyTakedown = mock.fn(async () => {});
const notifyReportResolved = mock.fn(async () => {});
// jest.requireActual: the real helpers, loaded after the mocks above.
const { DuplicateHelper } = await import("../helpers/DuplicateHelper.js");
const { ReviewerHelper } = await import("../helpers/ReviewerHelper.js");
const helpers = {
  CommonsMailHelper: { notifyTakedown, notifyReportResolved },
  DuplicateHelper,
  ContentLibraryHelper: {
    requestApiBase: () => "http://api",
    signedPendingUrl: mock.fn(async (id: string, name: string) => `signed:${id}/${name}`),
    previewToken: () => "tok",
    fileUrls: () => ({}),
    packagePrefix: (dir: string) => `commons/${dir}`,
    listLiveKeys: mock.fn(async (): Promise<string[]> => [])
  },
  ReviewerHelper,
  PublishHelper: {
    approve: mock.fn(async () => {}),
    reject: mock.fn(async () => {}),
    requestChanges: mock.fn(async () => {}),
    remove: mock.fn(async () => {}),
    editablePayload: mock.fn(async () => ({ name: "Live", license: "WC", detail: {} })),
    diffFields: mock.fn(() => [{ key: "name", from: "Live", to: "Proposed" }]),
    fileSummary: (files: AssetFile[]) => files.map((f) => ({ name: f.name, action: f.action, role: f.name }))
  },
  QualityHelper: { score: mock.fn(async () => ({})) },
  userNames: mock.fn(async () => ({ user0000001: "Sub Mitter", owner000001: "Ow Ner" })),
  isServerAdmin: mock.fn(async () => false)
};
mock.module("../helpers/index.js", { exports: helpers });
const clearAllMocks = () => clearMocksIn(mauticExports, helpers);

const { CommonsAdminController } = await import("../controllers/CommonsAdminController.js");
const { isServerAdmin, PublishHelper } = helpers;
const { CommonsMauticHelper } = mauticExports;

/** What the mocked `json` returns for error responses. */
type JsonOut = { obj: { errors?: string[] }; status: number; musicEditor?: boolean; declined?: string[] };
/** The fields of the reviewer submission detail these tests read. */
interface SubmissionDetail {
  id: string;
  type: string;
  isThirdParty: boolean;
  isNewAsset: boolean;
  files: { url: string }[];
  diff: { fields: { key: string; from: unknown; to: unknown }[] };
  previewUrl: string;
  submittedByName: string;
  detailFields?: AssetDetailField[];
  live: { contributors: Contributor[] };
  qualityDetail: unknown;
}
/** The fields of a reviewer queue row these tests read. */
interface QueueOut extends QueueRow {
  qualityDetail?: unknown;
  rightsFlag: boolean;
  possibleDuplicate: boolean;
  isNewAsset: boolean;
}
type MockFn = (...args: never[]) => unknown;
type RepoOverrides = Partial<Record<"submission" | "asset" | "assetFile" | "report" | "song", Record<string, MockFn>>>;
type ReviewerUser = Pick<AuthenticatedUser, "id" | "email" | "checkAccess"> & { churchId?: string };

const res = {} as express.Response;

const pending = (): Submission => ({ id: "sub00000001", assetId: "asset000001", submittedBy: "user0000001", status: "pending", type: "correction", payload: { name: "Proposed" } });

function adminController(overrides: RepoOverrides = {}, admin = true, au: ReviewerUser = { id: "admin000001", email: "admin@example.com", checkAccess: () => admin }) {
  const repos = {
    submission: {
      loadById: mock.fn(async (): Promise<Submission> => pending()),
      loadQueue: mock.fn(async (): Promise<QueueRow[]> => []),
      loadMine: mock.fn(async (): Promise<QueueRow[]> => []),
      countSubmitterStats: mock.fn(async () => ({ total: 3, approved: 2 })),
      countByStatus: mock.fn(async () => 4)
    },
    asset: {
      loadById: mock.fn(async (): Promise<Asset> => ({ id: "asset000001", assetType: "song", name: "Live", status: "published", publisherUserId: "owner000001", publishedSubmissionId: "sub00000000" })),
      update: mock.fn(async () => {}),
      loadByIds: mock.fn(async (): Promise<Asset[]> => []),
      loadByPublisher: mock.fn(async (): Promise<Asset[]> => []),
      isPublisher: mock.fn(async (a: Asset, u?: string) => !!u && a?.publisherUserId === u),
      loadPublisherIds: mock.fn(async (a: Asset) => [a?.publisherUserId].filter(Boolean)),
      setPublishers: mock.fn(async () => {})
    },
    assetFile: { loadBySubmission: mock.fn(async (): Promise<AssetFile[]> => [{ name: "tune.abc", action: "add" }]), loadLive: mock.fn(async (): Promise<AssetFile[]> => []) },
    report: { loadById: mock.fn(async (): Promise<Report> => ({ id: "rep00000001", assetId: "asset000001", reason: "copyright", status: "open" })), update: mock.fn(async () => {}), loadAll: mock.fn(async (): Promise<Report[]> => []) },
    song: { loadPublishedForDuplicates: mock.fn(async (): Promise<SongView[]> => []), loadSatellite: mock.fn(async (): Promise<Song> => ({ assetId: "asset000001", contributors: JSON.stringify([{ name: "Ada", what: "new song", submissionId: "sub00000000" }]) })) }
  };
  for (const [k, v] of Object.entries(overrides)) Object.assign(repos[k as keyof RepoOverrides], v);
  const controller = new CommonsAdminController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (au: AuthenticatedUser) => unknown) => action(au as AuthenticatedUser),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const req = (body: Record<string, unknown> = {}, id = "sub00000001", query: Record<string, string> = {}) => ({ params: { id }, body, query, headers: {} } as express.Request<{ id: string }>);

/** A signed-in user listed in COMMONS_MUSIC_EDITORS by email, with no Server/Admin permission. */
function editorController(overrides: RepoOverrides = {}) {
  mockEnv.commonsMusicEditors = "someone0001, editor@example.com";
  return adminController(overrides, false, { id: "editor00001", email: "Editor@Example.com", checkAccess: () => false });
}

describe("admin submissions", () => {
  beforeEach(() => {
    clearAllMocks();
    mockEnv.commonsMusicEditors = "";
  });

  it("returns pendingCount on /status only for admins", async () => {
    const { controller, repos } = adminController();
    assert.deepEqual(await controller.status(req(), res), { admin: true, musicEditor: false, pendingCount: 4 });
    assertCalledWith(repos.submission.countByStatus, "pending");
    const { controller: visitor } = adminController({}, false);
    assert.deepEqual(await visitor.status(req(), res), { admin: false, musicEditor: false });
  });

  it("finds a server admin on /status whose token has no church permissions (the WorshipCommons site's)", async () => {
    asMock(isServerAdmin).mock.mockImplementationOnce(async () => (true));
    const { controller } = adminController({}, false);
    assert.deepEqual(await controller.status(req(), res), { admin: true, musicEditor: false, pendingCount: 4 });
    assertCalledWith(isServerAdmin, "admin000001");
  });

  it("does not infer admin rights for a scoped church token from the underlying account", async () => {
    const { controller } = adminController({}, false, { id: "admin000001", email: "admin@example.com", churchId: "c1", checkAccess: () => false });
    assert.deepEqual(await controller.status(req(), res), { admin: false, musicEditor: false });
    assert.equal(isServerAdmin.mock.callCount(), 0);
  });

  it("gates everything on Server/Admin", async () => {
    const { controller } = adminController({}, false);
    assert.deepEqual(await controller.submissions(req(), res), { obj: {}, status: 401 });
    assert.deepEqual(await controller.approve(req(), res), { obj: {}, status: 401 });
    assert.deepEqual(await controller.remove(req({ reason: "policy" }), res), { obj: {}, status: 401 });
  });

  it("approves a pending submission through PublishHelper", async () => {
    const { controller } = adminController();
    assert.deepEqual(await controller.approve(req({ note: "ok" }), res), { status: "approved", assetId: "asset000001", declined: [] });
    assertCalledWithArgs(PublishHelper.approve, anything(), objectContaining({ id: "sub00000001" }), objectContaining({ id: "asset000001" }), "admin000001", "ok", []);
  });

  it("lets a reviewer approve their own submission", async () => {
    const { controller } = adminController({ submission: { loadById: mock.fn(async () => ({ ...pending(), submittedBy: "admin000001" })) } });
    assert.deepEqual(await controller.approve(req(), res), { status: "approved", assetId: "asset000001", declined: [] });
    assertCalledWithArgs(PublishHelper.approve, anything(), objectContaining({ submittedBy: "admin000001" }), anything(), "admin000001", undefined, []);
  });

  it("refuses to approve anything not pending or whose asset was removed", async () => {
    const { controller, repos } = adminController({ submission: { loadById: mock.fn(async () => ({ ...pending(), status: "approved" })) } });
    assert.equal((await controller.approve(req(), res) as JsonOut).status, 400);
    repos.submission.loadById.mock.mockImplementationOnce(async () => (pending()));
    repos.asset.loadById.mock.mockImplementationOnce(async () => ({ id: "asset000001", status: "removed" }));
    assert.equal((await controller.approve(req(), res) as JsonOut).status, 400);
    assert.equal(PublishHelper.approve.mock.callCount(), 0);
  });

  it("rejection needs a known reason and a note the submitter can learn from", async () => {
    const { controller } = adminController();
    assert.equal((await controller.reject(req({ reason: "quality" }), res) as JsonOut).status, 400);
    assert.equal((await controller.reject(req({ reason: "meh", note: "x" }), res) as JsonOut).status, 400);
    assert.deepEqual(await controller.reject(req({ reason: "quality", note: "needs a bridge" }), res), { status: "rejected" });
    assertCalledWithArgs(PublishHelper.reject, anything(), objectContaining({ id: "sub00000001" }), objectContaining({ id: "asset000001" }), "admin000001", "quality", "needs a bridge");
  });

  it("accepts ccli as a reject reason", async () => {
    const { controller } = adminController();
    assert.deepEqual(await controller.reject(req({ reason: "ccli", note: "in the CCLI catalog" }), res), { status: "rejected" });
    assertCalledWithArgs(PublishHelper.reject, anything(), objectContaining({ id: "sub00000001" }), objectContaining({ id: "asset000001" }), "admin000001", "ccli", "in the CCLI catalog");
  });

  it("detail carries the diff, signed pending urls, third-party badge and a token-bearing preview url", async () => {
    const { controller } = adminController();
    const detail = await controller.submission(req(), res) as SubmissionDetail;
    assert.equal(detail.isThirdParty, true);
    assert.equal(detail.isNewAsset, false);
    assert.equal(detail.files[0].url, "signed:sub00000001/tune.abc");
    assert.deepEqual(detail.diff.fields, [{ key: "name", from: "Live", to: "Proposed" }]);
    assert.equal(detail.previewUrl, "http://localhost:3104/preview/submission/sub00000001?token=tok");
    assert.equal(detail.submittedByName, "Sub Mitter");
    assert.equal(detail.detailFields?.some((f: AssetDetailField) => f.key === "chordPro"), true);
  });

  it("carries the proposal type on the queue and the detail, and the song's contributors on the detail", async () => {
    const { controller } = adminController({ submission: { loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song" }]) } });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].type, "correction");
    const detail = await controller.submission(req(), res) as SubmissionDetail;
    assert.equal(detail.type, "correction");
    assert.deepEqual(detail.live.contributors, [{ name: "Ada", what: "new song", submissionId: "sub00000000" }]);
    assertMatches(detail.detailFields.map((f: AssetDetailField) => f.key), arrayContaining(["parentSongId", "relationLabel", "translator", "arranger"]));
  });

  it("exposes qualityDetail from the payload on the queue and detail, without leaking payload on the queue", async () => {
    const qualityDetail = { heuristic: 26, parts: ["demo", "scripture", "themes"], llm: 0, notes: "completeness heuristic only — not an AI judgment" };
    const { controller, repos } = adminController({
      submission: {
        loadById: mock.fn(async () => ({ ...pending(), payload: { name: "Proposed", qualityDetail } })),
        loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", payload: { name: "Proposed", qualityDetail } }])
      }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.deepEqual(rows[0].qualityDetail, qualityDetail);
    assert.equal(rows[0].payload, undefined);
    assert.equal(rows[0].rightsFlag, false);
    assert.equal(rows[0].possibleDuplicate, false);
    repos.submission.loadById.mock.mockImplementationOnce(async () => ({ ...pending(), payload: { name: "Proposed", qualityDetail } }));
    const detail = await controller.submission(req(), res) as SubmissionDetail;
    assert.deepEqual(detail.qualityDetail, qualityDetail);
  });

  it("flags GEMA/PRS/publisher answers on the queue without leaking payload", async () => {
    const { controller } = adminController({ submission: { loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", payload: { name: "Proposed", detail: { proAnswer: "Yes — registered with GEMA" } } }]) } });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].rightsFlag, true);
    assert.equal(rows[0].payload, undefined);
  });

  it("flags a near-duplicate when the same submitter has another pending or published asset with a similar name", async () => {
    const { controller } = adminController({
      submission: {
        loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", assetName: "Amazing Grace Chorus", payload: { name: "Amazing Grace Chorus" } }]),
        loadMine: mock.fn(async () => [{ assetId: "asset000777", payload: { name: "Amazing Grace" }, assetName: "Amazing Grace" }])
      },
      asset: { loadByPublisher: mock.fn(async () => [{ id: "asset000777", name: "Amazing Grace", status: "published" }]) }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].possibleDuplicate, true);
    assert.equal(rows[0].payload, undefined);
  });

  it("flags a duplicate of a published song nobody in this submitter's history wrote", async () => {
    const { controller } = adminController({
      submission: { loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", assetName: "The Old Rugged Cross", payload: { name: "The Old Rugged Cross", detail: { writer: "A Newcomer" } } }]) },
      song: { loadPublishedForDuplicates: mock.fn(async () => [{ id: "asset000555", title: "Old Rugged Cross", writer: "George Bennard", chordPro: "" }]) }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].possibleDuplicate, true);
  });

  it("flags a published song whose first sung line matches, even under a different title", async () => {
    const { controller } = adminController({
      submission: { loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", assetName: "Grace Astounding", payload: { name: "Grace Astounding", detail: { chordPro: "Verse 1\n[G]Amazing grace! how [C]sweet the [G]sound," } } }]) },
      song: { loadPublishedForDuplicates: mock.fn(async () => [{ id: "asset000556", title: "Amazing Grace", writer: "John Newton", chordPro: "{title: Amazing Grace}\n\nVerse 1\nAmazing grace! how sweet the sound," }]) }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].possibleDuplicate, true);
  });

  it("does not flag the same asset as a duplicate of itself", async () => {
    const { controller } = adminController({
      submission: {
        loadQueue: mock.fn(async () => [{ ...pending(), assetType: "song", assetName: "Hope", payload: { name: "Hope" } }]),
        loadMine: mock.fn(async () => [{ assetId: "asset000001", payload: { name: "Hope" } }])
      },
      asset: { loadByPublisher: mock.fn(async () => [{ id: "asset000001", name: "Hope", status: "pending" }]) },
      song: { loadPublishedForDuplicates: mock.fn(async () => [{ id: "asset000001", title: "Hope", writer: "Anon", chordPro: "" }]) }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].possibleDuplicate, false);
  });
});

describe("request changes", () => {
  beforeEach(() => clearAllMocks());

  it("sends a pending submission back to draft with the note", async () => {
    const { controller } = adminController();
    assert.deepEqual(await controller.requestChanges(req({ note: "  Please add the bridge chords.  " }), res), { status: "draft" });
    assertCalledWithArgs(PublishHelper.requestChanges, anything(), objectContaining({ id: "sub00000001" }), "admin000001", "Please add the bridge chords.");
  });

  it("needs a note and clips it to 500 characters", async () => {
    const { controller } = adminController();
    assert.equal((await controller.requestChanges(req({}), res) as JsonOut).status, 400);
    assert.equal((await controller.requestChanges(req({ note: "   " }), res) as JsonOut).status, 400);
    await controller.requestChanges(req({ note: "x".repeat(600) }), res);
    assert.equal((asMock(PublishHelper.requestChanges).mock.calls[0].arguments[3]).length, 500);
  });

  it("409s when the submission is not pending", async () => {
    const { controller } = adminController({ submission: { loadById: mock.fn(async () => ({ ...pending(), status: "draft" })) } });
    const out = await controller.requestChanges(req({ note: "again" }), res) as JsonOut;
    assert.equal(out.status, 409);
    assert.equal(PublishHelper.requestChanges.mock.callCount(), 0);
  });

  it("404s an unknown submission and 401s a non-reviewer", async () => {
    const { controller } = adminController({ submission: { loadById: mock.fn(async (): Promise<Submission | undefined> => undefined) } });
    assert.equal((await controller.requestChanges(req({ note: "x" }), res) as JsonOut).status, 404);
    const { controller: visitor } = adminController({}, false);
    assert.deepEqual(await visitor.requestChanges(req({ note: "x" }), res), { obj: {}, status: 401 });
  });
});

describe("partial approve", () => {
  beforeEach(() => clearAllMocks());
  const proposed = [{ name: "lyrics.chordpro", action: "replace" }, { name: "demoAudio.mp3", action: "add" }, { name: "sheetPdf.pdf", action: "add" }];

  it("passes validated declines through to PublishHelper and echoes them", async () => {
    const { controller } = adminController({ assetFile: { loadBySubmission: mock.fn(async () => proposed), loadLive: mock.fn(async () => [{ name: "lyrics.chordpro" }]) } });
    const out = await controller.approve(req({ note: "score is good", declineFiles: [{ name: "sheetPdf.pdf", reason: " blurry scan " }] }), res);
    assert.deepEqual(out, { status: "approved", assetId: "asset000001", declined: ["sheetPdf.pdf"] });
    assertCalledWithArgs(PublishHelper.approve, anything(), anything(), anything(), "admin000001", "score is good", [{ name: "sheetPdf.pdf", reason: "blurry scan" }]);
  });

  it("refuses names outside the proposal, missing reasons, duplicates and a non-list body", async () => {
    const { controller } = adminController({ assetFile: { loadBySubmission: mock.fn(async () => proposed), loadLive: mock.fn(async (): Promise<AssetFile[]> => []) } });
    for (const declineFiles of [
      [{ name: "cover.webp", reason: "x" }],
      [{ name: "sheetPdf.pdf" }],
      [{ name: "sheetPdf.pdf", reason: "a" }, { name: "sheetPdf.pdf", reason: "b" }],
      "sheetPdf.pdf"
    ]) {
      const out = await controller.approve(req({ declineFiles }), res) as JsonOut;
      assert.equal(out.status, 400);
    }
    assert.equal(PublishHelper.approve.mock.callCount(), 0);
  });

  it("only lets a required file be declined when the live asset still has one", async () => {
    const template = { id: "asset000001", assetType: "freeshow/template", name: "Wide", status: "published", publisherUserId: "owner000001", publishedSubmissionId: "sub00000000" };
    const files = [{ name: "content.fstemplate", action: "replace" }];
    const decline = { declineFiles: [{ name: "content.fstemplate", reason: "keep the old one" }] };
    const { controller, repos } = adminController({ asset: { loadById: mock.fn(async () => template) }, assetFile: { loadBySubmission: mock.fn(async () => files), loadLive: mock.fn(async (): Promise<AssetFile[]> => []) } });
    assert.equal((await controller.approve(req(decline), res) as JsonOut).status, 400);
    repos.assetFile.loadLive.mock.mockImplementationOnce(async () => ([{ name: "content.fstemplate" }]));
    assert.deepEqual((await controller.approve(req(decline), res) as JsonOut).declined, ["content.fstemplate"]);
  });
});

describe("music editor", () => {
  beforeEach(() => clearAllMocks());
  const sameRights = (): Submission => ({ ...pending(), payload: { name: "Proposed", license: "WC", detail: { writer: "Someone" } } });

  it("shows up on /status with the pending count", async () => {
    const { controller } = editorController();
    assert.deepEqual(await controller.status(req(), res), { admin: false, musicEditor: true, pendingCount: 4 });
  });

  it("is matched by user id as well as email, and not when the list is empty", async () => {
    const { controller } = editorController();
    mockEnv.commonsMusicEditors = "editor00001";
    assert.equal((await controller.status(req(), res) as JsonOut).musicEditor, true);
    mockEnv.commonsMusicEditors = "";
    assert.deepEqual(await controller.status(req(), res), { admin: false, musicEditor: false });
    assert.deepEqual(await controller.submissions(req(), res), { obj: {}, status: 401 });
  });

  it("can read the queue and a submission detail", async () => {
    const { controller } = editorController();
    assert.deepEqual(await controller.submissions(req(), res), []);
    const detail = await controller.submission(req(), res) as SubmissionDetail;
    assert.equal(detail.id, "sub00000001");
  });

  it("can approve, request changes and reject when the rights stand", async () => {
    const { controller } = editorController({ submission: { loadById: mock.fn(async () => sameRights()) } });
    assert.deepEqual(await controller.approve(req({ note: "proofread" }), res), { status: "approved", assetId: "asset000001", declined: [] });
    assertCalledWithArgs(PublishHelper.approve, anything(), anything(), anything(), "editor00001", "proofread", []);
    assert.deepEqual(await controller.requestChanges(req({ note: "bar 12 is wrong" }), res), { status: "draft" });
    assert.deepEqual(await controller.reject(req({ reason: "quality", note: "unreadable" }), res), { status: "rejected" });
  });

  const rightsChanges: [string, Submission["payload"], AssetFile[]][] = [
    ["license", { name: "Proposed", license: "CC-BY", detail: {} }, []],
    ["proAnswer", { name: "Proposed", license: "WC", detail: { proAnswer: "Yes, GEMA" } }, []],
    ["recordingOwned", { name: "Proposed", license: "WC", detail: { recordingOwned: true } }, []],
    ["demoAudio.mp3", { name: "Proposed", license: "WC", detail: {} }, [{ name: "demoAudio.mp3", action: "add" }]]
  ];
  for (const [what, payload, files] of rightsChanges) {
    it(`gets a 403 when the proposal changes rights (${what})`, async () => {
      const { controller } = editorController({
        submission: { loadById: mock.fn(async () => ({ ...pending(), payload })) },
        assetFile: { loadBySubmission: mock.fn(async () => files) }
      });
      const out = await controller.approve(req({}), res) as JsonOut;
      assert.equal(out.status, 403);
      assert.ok(out.obj.errors[0].includes("Rights changes need a server admin"));
      assert.ok(out.obj.errors[0].includes(what));
      assert.equal(PublishHelper.approve.mock.callCount(), 0);
    });
  }

  it("cannot approve a brand-new asset, whose license is being set for the first time", async () => {
    const { controller } = editorController({ asset: { loadById: mock.fn(async () => ({ id: "asset000001", assetType: "song", status: "pending", publisherUserId: "user0000001" })) } });
    const out = await controller.approve(req({}), res) as JsonOut;
    assert.equal(out.status, 403);
  });

  it("gets a 403 on reports, feature, remove and the other admin-only routes", async () => {
    const { controller } = editorController();
    for (const call of [
      () => controller.reports(req(), res),
      () => controller.claim(req({}, "rep00000001"), res),
      () => controller.resolve(req({ resolution: "dismissed", action: "none" }, "rep00000001"), res),
      () => controller.assets(req(), res),
      () => controller.unpublish(req({}, "asset000001"), res),
      () => controller.republish(req({}, "asset000001"), res),
      () => controller.remove(req({ reason: "policy" }, "asset000001"), res),
      () => controller.feature(req({}, "asset000001"), res),
      () => controller.scoreMissing(req(), res),
      () => controller.syncAudio(req(), res)
    ]) {
      const out = await call() as JsonOut;
      assert.equal(out.status, 403);
      assert.deepEqual(out.obj.errors, ["Server admin required"]);
    }
    assert.equal(PublishHelper.remove.mock.callCount(), 0);
  });

  it("sync-audio registers titled stems zips listed in the package audio folder", async () => {
    const { ContentLibraryHelper } = helpers;
    ContentLibraryHelper.listLiveKeys.mock.mockImplementationOnce(async () => (["God's Love Outpoured-God's Love Outpoured-D-112.00bpm.zip"]));
    const create = mock.fn(async (f: AssetFile) => f);
    const { controller } = adminController({
      song: { loadPublishedSummaries: mock.fn(async () => [{ id: "0iO4XfQPq7T" }]) },
      assetFile: {
        loadLiveMany: mock.fn(async () => ({
          "0iO4XfQPq7T": [
            { name: "songs/en/gods-love-outpoured-0iO4XfQPq7T/masters/song.json" },
            { name: "songs/en/gods-love-outpoured-0iO4XfQPq7T/output/audio.zip" }
          ]
        })),
        create
      }
    });
    assert.deepEqual(await controller.syncAudio(req(), res), { scanned: 1, added: 1 });
    assertCalledWithArgs(create, objectContaining({
      assetId: "0iO4XfQPq7T",
      name: "songs/en/gods-love-outpoured-0iO4XfQPq7T/output/audio/God's Love Outpoured-God's Love Outpoured-D-112.00bpm.zip",
      action: "add"
    }));
  });

  it("server admins are unaffected by the rights check", async () => {
    mockEnv.commonsMusicEditors = "editor@example.com";
    const { controller } = adminController({ submission: { loadById: mock.fn(async () => ({ ...pending(), payload: { name: "Proposed", license: "CC-BY" } })) } });
    assert.deepEqual(await controller.approve(req({}), res), { status: "approved", assetId: "asset000001", declined: [] });
  });
});

describe("admin reports and assets", () => {
  beforeEach(() => clearAllMocks());

  it("claim moves open → reviewing only", async () => {
    const { controller, repos } = adminController();
    assert.deepEqual(await controller.claim(req({}, "rep00000001"), res), { status: "reviewing" });
    assertCalledWith(repos.report.update, "rep00000001", { status: "reviewing", reviewedBy: "admin000001" });
    repos.report.loadById.mock.mockImplementationOnce(async () => ({ id: "rep00000001", status: "resolved" }));
    assert.equal((await controller.claim(req({}, "rep00000001"), res) as JsonOut).status, 400);
  });

  it("an upheld copyright report with action=remove takes the asset down with the copyright reason", async () => {
    const { controller, repos } = adminController();
    assert.deepEqual(await controller.resolve(req({ resolution: "upheld", note: "confirmed", action: "remove" }, "rep00000001"), res), { status: "resolved" });
    assertCalledWithArgs(PublishHelper.remove, anything(), objectContaining({ id: "asset000001" }), "copyright");
    assertCalledWithArgs(repos.report.update, "rep00000001", objectContaining({ status: "resolved", resolution: "upheld", resolutionNote: "confirmed" }));
  });

  it("emails the publisher and the reporter when a report takes the song down", async () => {
    const { controller, repos } = adminController({ report: { loadById: mock.fn(async () => ({ id: "rep00000001", assetId: "asset000001", reason: "copyright", status: "open", email: "reporter@example.com" })) } });
    await controller.resolve(req({ resolution: "upheld", note: "confirmed", action: "unpublish" }, "rep00000001"), res);
    assertCalledWithArgs(repos.asset.update, "asset000001", objectContaining({ status: "unpublished" }));
    assertCalledWithArgs(notifyTakedown, objectContaining({ id: "asset000001" }), objectContaining({ id: "rep00000001" }), ["owner000001"]);
    assertCalledWithArgs(notifyReportResolved, objectContaining({ email: "reporter@example.com", resolutionNote: "confirmed" }), "upheld");
  });

  it("emails only the reporter when nothing is taken down", async () => {
    const { controller } = adminController();
    await controller.resolve(req({ resolution: "dismissed", note: "no issue", action: "none" }, "rep00000001"), res);
    assert.equal(notifyTakedown.mock.callCount(), 0);
    assertCalledWithArgs(notifyReportResolved, objectContaining({ resolutionNote: "no issue" }), "dismissed");
  });

  it("sends nothing when the resolution is refused", async () => {
    const { controller } = adminController();
    assert.equal((await controller.resolve(req({ resolution: "maybe", action: "none" }, "rep00000001"), res) as JsonOut).status, 400);
    assert.equal(notifyReportResolved.mock.callCount(), 0);
    assert.equal(notifyTakedown.mock.callCount(), 0);
  });

  it("dismissed with action=none leaves the asset alone; unknown resolutions are refused", async () => {
    const { controller, repos } = adminController();
    await controller.resolve(req({ resolution: "dismissed", note: "no issue", action: "none" }, "rep00000001"), res);
    assert.equal(PublishHelper.remove.mock.callCount(), 0);
    assert.equal(repos.asset.update.mock.callCount(), 0);
    assert.equal((await controller.resolve(req({ resolution: "maybe", action: "none" }, "rep00000001"), res) as JsonOut).status, 400);
  });

  it("replaces an asset's publishers, primary first, and resyncs everyone whose counts moved", async () => {
    const { controller, repos } = adminController();
    const out = await controller.setPublishers(req({ userIds: ["user0000001", "owner000001", "user0000001"] }, "asset000001"), res) as { publishers: { id: string; name: string }[] };
    assertCalledWith(repos.asset.setPublishers, "asset000001", ["user0000001", "owner000001"], "admin000001");
    assert.deepEqual(out.publishers, [{ id: "user0000001", name: "Sub Mitter" }, { id: "owner000001", name: "Ow Ner" }]);
    assert.equal(CommonsMauticHelper.syncWriter.mock.callCount(), 2);
  });

  it("refuses bad publisher lists and non-admins", async () => {
    const { controller, repos } = adminController();
    assert.equal((await controller.setPublishers(req({ userIds: "owner000001" }, "asset000001"), res) as JsonOut).status, 400);
    assert.equal((await controller.setPublishers(req({ userIds: ["x'; drop"] }, "asset000001"), res) as JsonOut).status, 400);
    const { controller: visitor } = adminController({}, false);
    assert.deepEqual(await visitor.setPublishers(req({ userIds: [] }, "asset000001"), res), { obj: {}, status: 401 });
    assert.equal(repos.asset.setPublishers.mock.callCount(), 0);
  });

  describe("linking an account to a writer", () => {
    const link = (rows: Author[], body: Record<string, unknown>, isAdmin = true) => {
      const { controller } = adminController({}, isAdmin);
      const author = {
        loadByName: mock.fn(async (name: string) => rows.find((r) => r.name === name)),
        loadByUserId: mock.fn(async (id: string) => rows.find((r) => r.userId === id)),
        findOrCreate: mock.fn(async (_name: string) => "author00009"),
        update: mock.fn(async (_id: string, _values: { userId?: string | null }) => {})
      };
      Object.assign((controller as unknown as { repos: object }).repos, { author });
      return { author, out: controller.linkAuthor(req(body), res) as Promise<JsonOut & { userName?: string }> };
    };
    const ELTON: Author = { id: "author00001", name: "Elton Smith" };

    it("links a co-writer, creating the writer when the library has only shared credits", async () => {
      const known = link([ELTON], { name: "Elton Smith", userId: "user0000001" });
      assert.equal((await known.out).userName, "Sub Mitter");
      assertCalledWith(known.author.update, "author00001", { userId: "user0000001" });
      const created = link([], { name: "New Writer", userId: "user0000001" });
      await created.out;
      assertCalledWith(created.author.update, "author00009", { userId: "user0000001" });
    });

    it("never moves a page between accounts or gives an account a second page", async () => {
      const taken = link([{ ...ELTON, userId: "owner000001" }], { name: "Elton Smith", userId: "user0000001" });
      assert.equal((await taken.out).status, 409);
      const second = link([ELTON, { id: "author00002", name: "Ada", userId: "user0000001" }], { name: "Elton Smith", userId: "user0000001" });
      assert.equal((await second.out).status, 409);
      assert.equal(taken.author.update.mock.callCount() + second.author.update.mock.callCount(), 0);
    });

    it("unlinks, and refuses bad input and non-admins", async () => {
      const off = link([{ ...ELTON, userId: "user0000001" }], { name: "Elton Smith", userId: null });
      await off.out;
      assertCalledWith(off.author.update, "author00001", { userId: null });
      assert.equal((await link([ELTON], { name: "", userId: "user0000001" }).out).status, 400);
      assert.equal((await link([ELTON], { name: "Elton Smith", userId: "x" }).out).status, 400);
      const visitor = link([ELTON], { name: "Elton Smith", userId: "user0000001" }, false);
      assert.equal((await visitor.out).status, 401);
      assert.equal(visitor.author.update.mock.callCount(), 0);
    });
  });

  it("does not badge a co-publisher's edit as third-party", async () => {
    const { controller } = adminController({ asset: { loadPublisherIds: mock.fn(async () => ["owner000001", "user0000001"]) } });
    assert.equal(((await controller.submission(req(), res)) as SubmissionDetail).isThirdParty, false);
  });

  it("unpublish/republish/remove follow the visibility state machine", async () => {
    const { controller, repos } = adminController();
    assert.deepEqual(await controller.unpublish(req({}, "asset000001"), res), { status: "unpublished" });
    assertCalledWithArgs(repos.asset.update, "asset000001", objectContaining({ status: "unpublished", removedReason: "policy" }));
    assert.equal((await controller.republish(req({}, "asset000001"), res) as JsonOut).status, 400);
    assert.equal((await controller.remove(req({ reason: "meh" }, "asset000001"), res) as JsonOut).status, 400);
    assert.deepEqual(await controller.remove(req({ reason: "policy" }, "asset000001"), res), { status: "removed" });
    assertCalledWithArgs(PublishHelper.remove, anything(), objectContaining({ id: "asset000001" }), "policy");
  });
  it("never flags an edit to an already-published asset as a duplicate", async () => {
    const { controller } = adminController({
      submission: { loadQueue: mock.fn(async () => [{ ...pending(), publishedSubmissionId: "sub000000009", assetType: "song", assetName: "Old Rugged Cross", payload: { name: "Old Rugged Cross" } }]) },
      song: { loadPublishedForDuplicates: mock.fn(async () => [{ id: "song00000001", title: "Old Rugged Cross", writer: "George Bennard", chordPro: "" }]) }
    });
    const rows = await controller.submissions(req(), res) as QueueOut[];
    assert.equal(rows[0].isNewAsset, false);
    assert.equal(rows[0].possibleDuplicate, false);
  });
});

describe("POST /commons/admin/song-scores", () => {
  const body = { doctrine: [{ songId: "YxPfAFYWOaG", denominationKey: "cat", agreement: 97, substance: 100 }, { songId: "notInHere01", denominationKey: "cat", agreement: 90, substance: 50 }], singability: [{ songId: "YxPfAFYWOaG", score: 77.4, lowReliability: false }] };
  const scoreController = (admin: boolean) => {
    const { controller, repos } = adminController({ asset: { loadByIds: mock.fn(async () => [{ id: "YxPfAFYWOaG" }]) } }, admin);
    const songScore = { replaceDoctrine: mock.fn(async () => {}), replaceSingability: mock.fn(async () => {}) };
    Object.assign(repos, { songScore });
    Object.assign(controller, { adminOnly: () => ({ status: 401 }) });
    return { controller, songScore };
  };

  it("stores the rows of songs this database holds and names the rest", async () => {
    const { controller, songScore } = scoreController(true);
    assert.deepEqual(await controller.songScores(req(body), res), { doctrine: 1, singability: 1, skipped: ["notInHere01"] });
    assertCalledWith(songScore.replaceDoctrine, [body.doctrine[0]]);
    assertCalledWith(songScore.replaceSingability, body.singability);
  });

  it("writes nothing for anyone but a server admin, or when a row is bad", async () => {
    const denied = scoreController(false);
    assert.equal((await denied.controller.songScores(req(body), res) as JsonOut).status, 401);
    const bad = scoreController(true);
    assert.equal((await bad.controller.songScores(req({ doctrine: [{ songId: "x" }] }), res) as JsonOut).status, 400);
    for (const { songScore } of [denied, bad]) assert.equal(songScore.replaceDoctrine.mock.callCount(), 0);
  });
});
