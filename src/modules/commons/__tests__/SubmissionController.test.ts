import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { anything, asMock, assertLastCalledWith, clearMocksIn, objectContaining } from "./matchers.js";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Asset, AssetFile, Submission, SubmissionPayload } from "../models/index.js";
import type { QueueRow } from "../repositories/SubmissionRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
// apihelper's published build is ESM-only, which Jest cannot parse. These helpers import it at load.
mock.module("../../membership/helpers/MauticHelper.js", { exports: { MauticHelper: { createAndTag: mock.fn(async (): Promise<undefined> => undefined) } } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper: { notifySubmittedInternal: mock.fn() } } });
mock.module("../controllers/CommonsBaseController.js", {
  exports: {
    CommonsBaseController: class {
      declare actionWrapper: (req: express.Request, res: express.Response, action: (au: AuthenticatedUser) => Promise<unknown>) => unknown;
      json(obj: unknown, status: number) { return { obj, status }; }
      actionWrapperAuth(req: express.Request, res: express.Response, fn: (au: AuthenticatedUser) => Promise<unknown>) { return this.actionWrapper(req, res, async (au: AuthenticatedUser) => (au?.id ? fn(au) : this.json({ errors: ["Sign in required"] }, 401))); }
    }
  }
});
const mockEnv = { commonsMusicEditors: "" };
mock.module("../../../shared/helpers/index.js", { exports: { Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } }, Environment: mockEnv } });
// jest.requireActual: the real ReviewerHelper, loaded after the mocks above.
const { ReviewerHelper } = await import("../helpers/ReviewerHelper.js");
mock.module("../helpers/index.js", {
  exports: {
  // imported by the code under test but unused here (Jest gave undefined)
    isUploadableName: undefined,
    ContentLibraryHelper: { requestApiBase: () => "http://api", signedPendingUrl: mock.fn(async () => "signed"), fileUrls: () => ({}) },
    PublishHelper: { discardProposed: mock.fn(async () => {}), editablePayload: mock.fn(async () => ({})) },
    ReviewerHelper,
    SubmissionHelper: { createDraft: mock.fn(), storeInline: mock.fn(), recordFile: mock.fn(), removeFile: mock.fn(), submit: mock.fn(), typeOf: (p: SubmissionPayload | undefined, a: Asset | undefined) => p?.type || (a?.publishedSubmissionId ? "correction" : "new") },
    userNames: mock.fn(async () => ({})),
    isServerAdmin: mock.fn(async () => false),
    fileSpec: (): undefined => undefined,
    notAcceptedMessage: (_d: unknown, n: string) => `${n} is not an accepted file`,
    INLINE_MAX_BYTES: 1,
    DEFAULT_MAX_FILE_BYTES: 1
  }
});

const { CommonsSubmissionController } = await import("../controllers/CommonsSubmissionController.js");
const helpers = await import("../helpers/index.js");
const { isServerAdmin, PublishHelper, SubmissionHelper } = helpers;
const otherMocks = [await import("../../membership/helpers/MauticHelper.js"), await import("../helpers/CommonsMailHelper.js")];
const clearAllMocks = () => clearMocksIn(helpers, ...otherMocks);

type JsonOut = { obj: unknown; status: number };
type Result = { id?: string; status?: number | string };
const request = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;
type UpdateRequest = Parameters<CommonsSubmissionController["update"]>[0];
const updateRequest = (r: Partial<UpdateRequest>) => r as UpdateRequest;

function controller(status = "pending", au: Partial<AuthenticatedUser> = { id: "user0000001", checkAccess: () => false }) {
  const repos = {
    submission: {
      loadById: mock.fn(async (): Promise<Submission> => ({ id: "sub00000001", assetId: "asset000001", submittedBy: "user0000001", status })),
      update: mock.fn(async (_id: string, _fields: Partial<Submission>) => {}),
      touchDraft: mock.fn(async (_id: string) => {}),
      loadMine: mock.fn(async (): Promise<QueueRow[]> => [{ id: "sub00000001", assetId: "asset000001", submittedBy: "user0000001", status, type: "correction", publisherUserId: "user0000001", publishedSubmissionId: "sub00000000", payload: {} }])
    },
    asset: { loadById: mock.fn(async (): Promise<Asset> => ({ id: "asset000001", assetType: "song", status: "pending" })), update: mock.fn(async (_id: string, _fields: Partial<Asset>) => {}), isPublisher: mock.fn(async (a: Asset | undefined, u?: string) => !!u && a?.publisherUserId === u), loadPublisherIds: mock.fn(async (a: Asset) => [a?.publisherUserId].filter(Boolean)) },
    assetFile: { loadBySubmission: mock.fn(async (): Promise<AssetFile[]> => []), loadLive: mock.fn(async (): Promise<AssetFile[]> => []) }
  };
  const c = new CommonsSubmissionController();
  Object.assign(c, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (u: AuthenticatedUser) => Promise<unknown>) => action(au as AuthenticatedUser),
    json: (obj: unknown, statusCode: number): JsonOut => ({ obj, status: statusCode })
  });
  return { controller: c, repos };
}

describe("CommonsSubmissionController.own", () => {
  beforeEach(() => {
    clearAllMocks();
    mockEnv.commonsMusicEditors = "";
  });
  const stranger = (email?: string) => ({ id: "other000001", email, checkAccess: () => false });

  it("hides someone else's submission from a plain user", async () => {
    const { controller: c } = controller("pending", stranger("other@example.com"));
    assert.equal((await c.get(request({ params: { id: "sub00000001" } }), res) as Result).status, 404);
  });

  it("lets a music editor read someone else's submission, like a server admin", async () => {
    mockEnv.commonsMusicEditors = "other@example.com";
    const { controller: c } = controller("pending", stranger("other@example.com"));
    assert.equal((await c.get(request({ params: { id: "sub00000001" } }), res) as Result).id, "sub00000001");
    const { controller: admin } = controller("pending", { id: "admin000001", checkAccess: () => true });
    assert.equal((await admin.get(request({ params: { id: "sub00000001" } }), res) as Result).id, "sub00000001");
  });
});

describe("CommonsSubmissionController.withdraw", () => {
  beforeEach(() => clearAllMocks());

  it("returns the submission to draft and keeps files and the pending asset", async () => {
    const { controller: c, repos } = controller();
    assert.deepEqual(await c.withdraw(request({ params: { id: "sub00000001" } }), res), { status: "draft" });
    assertCalledWith(repos.submission.update, "sub00000001", { status: "draft" });
    assertCalledWith(repos.submission.touchDraft, "sub00000001"); // the retention clock restarts
    assert.equal(PublishHelper.discardProposed.mock.callCount(), 0);
  });

  it("refuses anything that is not pending", async () => {
    const { controller: c, repos } = controller("draft");
    const result = await c.withdraw(request({ params: { id: "sub00000001" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.submission.update.mock.callCount(), 0);
  });
});

describe("CommonsSubmissionController proposal type", () => {
  beforeEach(() => clearAllMocks());

  it("lists the type on /mine", async () => {
    const { controller: c } = controller();
    const rows = await c.mine(request({ query: {} }), res) as QueueRow[];
    assertObjectContains(rows[0], { id: "sub00000001", type: "correction", isNewAsset: false, isThirdParty: false });
  });

  it("re-resolves the type column when a draft's payload changes", async () => {
    const { controller: c, repos } = controller("draft");
    repos.asset.loadById.mock.mockImplementationOnce(async () => ({ id: "asset000001", assetType: "song", status: "published", publishedSubmissionId: "sub00000000" }));
    const result = await c.update(updateRequest({ params: { id: "sub00000001" }, body: { payload: { name: "x", type: "removal" }, note: "please take this down for me" } }), res) as JsonOut;
    assert.equal(result.status, 204);
    assertCalledWith(repos.submission.update, "sub00000001", { payload: { name: "x", type: "removal" }, type: "removal", note: "please take this down for me" });
    repos.asset.loadById.mock.mockImplementationOnce(async () => ({ id: "asset000001", assetType: "song", status: "published", publishedSubmissionId: "sub00000000" }));
    await c.update(updateRequest({ params: { id: "sub00000001" }, body: { payload: { name: "x" } } }), res);
    assertLastCalledWith(repos.submission.update, "sub00000001", objectContaining({ type: "correction" }));
  });
});

describe("CommonsSubmissionController draft retention clock", () => {
  beforeEach(() => clearAllMocks());

  it("restarts on a save, an added file and a removed file", async () => {
    const { controller: c, repos } = controller("draft");
    asMock(SubmissionHelper.recordFile).mock.mockImplementationOnce(async () => ({ ok: true, value: {} }));
    await c.update(updateRequest({ params: { id: "sub00000001" }, body: { payload: { name: "x" } } }), res);
    await c.addFile({ params: { id: "sub00000001" }, body: { name: "tune.mid" } } as Parameters<typeof c.addFile>[0], res);
    await c.removeFile(request({ params: { id: "sub00000001", name: "tune.mid" } }), res);
    assert.equal(repos.submission.touchDraft.mock.callCount(), 3);
  });
});

describe("CommonsSubmissionController.update — draft title", () => {
  beforeEach(() => clearAllMocks());
  const save = async (asset: Asset, name: string) => {
    const { controller: c, repos } = controller("draft");
    repos.asset.loadById.mock.mockImplementation(async () => asset);
    await c.update(updateRequest({ params: { id: "sub00000001" }, body: { payload: { name } } }), res);
    return repos.asset.update;
  };

  it("a new title replaces the one the draft started with", async () => {
    const update = await save({ id: "asset000001", assetType: "song", status: "pending", name: "Silent Night" }, " Stille Nacht ");
    assertCalledWith(update, "asset000001", { name: "Stille Nacht" });
  });

  it("a published song keeps its title until a reviewer approves the change", async () => {
    const update = await save({ id: "asset000001", assetType: "song", status: "published", publishedSubmissionId: "sub00000000", name: "Silent Night" }, "Stille Nacht");
    assert.equal(update.mock.callCount(), 0);
  });
});

describe("CommonsSubmissionController.submit — reviewer bypass", () => {
  beforeEach(() => clearAllMocks());
  const req = request({ params: { id: "sub00000001" } });

  it("marks a reviewer's own draft, looking a server admin up when the site token carries no permissions", async () => {
    asMock(SubmissionHelper.submit).mock.mockImplementation(async () => ({ ok: true, value: { status: "pending" } }));
    const { controller: c } = controller("draft");
    await c.submit(req, res);
    assertLastCalledWith(SubmissionHelper.submit, anything(), anything(), anything(), { byReviewer: false });
    asMock(isServerAdmin).mock.mockImplementationOnce(async () => (true));
    await c.submit(req, res);
    assertCalledWith(isServerAdmin, "user0000001");
    assertLastCalledWith(SubmissionHelper.submit, anything(), anything(), anything(), { byReviewer: true });
  });

  it("never passes the bypass to a contributor's draft that a reviewer submits", async () => {
    asMock(SubmissionHelper.submit).mock.mockImplementation(async () => ({ ok: true, value: { status: "pending" } }));
    const { controller: c } = controller("draft", { id: "admin000001", checkAccess: () => true });
    await c.submit(req, res);
    assertLastCalledWith(SubmissionHelper.submit, anything(), anything(), anything(), { byReviewer: false });
  });
});
