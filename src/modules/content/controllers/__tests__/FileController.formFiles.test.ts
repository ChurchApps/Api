import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Environment: { contentApi: "https://api.test/content" }, Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } } });
const forFile = mock.fn(async () => ({ name: "dropbox", provider: { getDownloadUrl: async () => "https://dl" } }));
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver: { forFile, forChurch: mock.fn(), forUrl: mock.fn(), publicUrl: mock.fn(), keyFromUrl: mock.fn() } } });
mock.module("../../helpers/ByosAuth.js", { exports: { BYOS_PROVIDERS: ["dropbox"] } });
mock.module("../../helpers/MinistryStuffStorageProvider.js", { exports: { QuotaExceededError: class QuotaExceededError extends Error {} } });
mock.module("@churchapps/apihelper", { exports: { EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" }, inferContentTypeFromKey: mock.fn(), resolveMaxUploadBytes: mock.fn((n: number) => n), StorageProviderFactory: {} } });
mock.module("../../helpers/GoogleDriveStorageProvider.js", { exports: { GoogleDriveStorageProvider: class {} } });
mock.module("@aws-sdk/s3-presigned-post", { exports: { createPresignedPost: mock.fn() } });
mock.module("@aws-sdk/client-s3", { exports: { S3Client: class {}, GetObjectCommand: class {}, PutObjectCommand: class {} } });

const { FileController } = await import("../FileController.js");

// A licence scan attached to a form answer: only the form routes may open it, never the generic file routes.
const formFile = { id: "ff1", churchId: "c1", contentType: "formSubmission", contentId: "sub1", fileName: "Blue Card.pdf", contentPath: "/c1/files/formSubmission/f1/q2/t/Blue Card.pdf", provider: "dropbox", externalId: "/c1/files/formSubmission/f1/q2/t/Blue Card.pdf" };

function makeController() {
  const repos = { file: { load: mock.fn(async () => formFile), loadById: mock.fn(async () => formFile), loadForContent: mock.fn(async () => [formFile]), save: mock.fn(), delete: mock.fn() } };
  const au = { churchId: "c1", groupIds: ["sub1"], checkAccess: () => true };
  const controller = new FileController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    authUser: () => au
  });
  return { controller, repos };
}

const req = { query: {} } as express.Request<{}, {}, null>;
const res = { set: mock.fn(), redirect: mock.fn() } as unknown as express.Response;
const statusOf = (r: unknown) => (r as { status?: number }).status;

describe("FileController form answer files", () => {
  it("download/:id does not redirect to the file", async () => {
    const { controller } = makeController();
    assert.equal(statusOf(await controller.download("ff1", req, res)), 404);
    assert.equal(forFile.mock.callCount(), 0);
  });

  it("download/:id/link does not hand out a link", async () => {
    assert.equal(statusOf(await makeController().controller.downloadLink("ff1", req, res)), 404);
  });

  it("get/:id hides the row", async () => {
    assert.equal(statusOf(await makeController().controller.get("ff1", req, res)), 404);
  });

  it("lists by content refuse the content type, whatever its case", async () => {
    for (const contentType of ["formSubmission", "FormSubmission", "formsubmission "]) {
      assert.equal(statusOf(await makeController().controller.getByContent(contentType, "sub1", req, res)), 401);
    }
  });

  it("save refuses to create or rewrite one", async () => {
    const { controller, repos } = makeController();
    assert.equal(statusOf(await controller.save({ body: [{ contentType: "formSubmission", contentId: "sub1", fileName: "x.pdf" }] } as express.Request, res)), 401);
    assert.equal(statusOf(await controller.save({ body: [{ id: "ff1", contentType: "website", fileName: "x.pdf" }] } as express.Request, res)), 401);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });

  it("postUrl refuses the content type", async () => {
    assert.equal(statusOf(await makeController().controller.getUploadUrl({ body: { contentType: "formSubmission", contentId: "sub1", fileName: "x.pdf", resourceId: "" } } as express.Request, res)), 401);
  });

  it("delete refuses it", async () => {
    const { controller, repos } = makeController();
    assert.equal(statusOf(await controller.delete("ff1", req, res)), 401);
    assert.equal(repos.file.delete.mock.callCount(), 0);
  });
});
