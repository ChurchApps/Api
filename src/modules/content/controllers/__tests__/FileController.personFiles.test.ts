import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Environment: { contentApi: "https://api.test/content" }, Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } } });
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver: { forFile: mock.fn(), forChurch: mock.fn(), forUrl: mock.fn(), publicUrl: mock.fn(), keyFromUrl: mock.fn() } } });
mock.module("../../helpers/ByosAuth.js", { exports: { BYOS_PROVIDERS: [] } });
mock.module("../../helpers/MinistryStuffStorageProvider.js", { exports: { QuotaExceededError: class QuotaExceededError extends Error {} } });
mock.module("@churchapps/apihelper", { exports: { EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" }, inferContentTypeFromKey: mock.fn(), resolveMaxUploadBytes: mock.fn((n: number) => n), StorageProviderFactory: {} } });
mock.module("../../helpers/GoogleDriveStorageProvider.js", { exports: { GoogleDriveStorageProvider: class {} } });
mock.module("@aws-sdk/s3-presigned-post", { exports: { createPresignedPost: mock.fn() } });
mock.module("@aws-sdk/client-s3", { exports: { S3Client: class {}, GetObjectCommand: class {}, PutObjectCommand: class {} } });

const { FileController } = await import("../FileController.js");

// The files table compares contentType case-insensitively, so "Person" matches the staff-only rows.
function makeController(canView: boolean) {
  const loadForContent = mock.fn(async () => [{ id: "f1", churchId: "c1", contentType: "person", contentId: "p1", fileName: "Background check.pdf" }]);
  const au = { churchId: "c1", checkAccess: () => canView };
  const controller = new FileController();
  Object.assign(controller, { repos: { file: { loadForContent } }, actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au) });
  return controller;
}

const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

describe("FileController person documents", () => {
  for (const contentType of ["Person", "PERSON", "person "]) {
    it(`refuses to list person documents for contentType ${JSON.stringify(contentType)} without People View`, async () => {
      const result = (await makeController(false).getByContent(contentType, "p1", req, res)) as { status?: number } | unknown[];
      assert.equal(Array.isArray(result) ? result.length : (result as { status?: number }).status, 401);
    });
  }

  it("still lists them for People View", async () => {
    const result = (await makeController(true).getByContent("Person", "p1", req, res)) as unknown[];
    assert.equal(result.length, 1);
  });
});
