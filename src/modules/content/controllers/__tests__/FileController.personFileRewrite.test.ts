import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Environment: { contentApi: "https://api.test/content" }, Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } } });
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver: { forFile: mock.fn(), forChurch: mock.fn(async () => ({ name: "disk", provider: { store: mock.fn(), remove: mock.fn() } })), forUrl: mock.fn(() => ({ provider: { remove: mock.fn() } })), publicUrl: mock.fn(() => "https://cdn.test/x"), keyFromUrl: mock.fn(() => "k") } } });
mock.module("../../helpers/ByosAuth.js", { exports: { BYOS_PROVIDERS: [] } });
mock.module("../../helpers/MinistryStuffStorageProvider.js", { exports: { QuotaExceededError: class QuotaExceededError extends Error {} } });
mock.module("@churchapps/apihelper", { exports: { EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" }, inferContentTypeFromKey: mock.fn(), resolveMaxUploadBytes: mock.fn((n: number) => n), StorageProviderFactory: {} } });
mock.module("../../helpers/GoogleDriveStorageProvider.js", { exports: { GoogleDriveStorageProvider: class {} } });
mock.module("@aws-sdk/s3-presigned-post", { exports: { createPresignedPost: mock.fn() } });
mock.module("@aws-sdk/client-s3", { exports: { S3Client: class {}, GetObjectCommand: class {}, PutObjectCommand: class {} } });

const { FileController } = await import("../FileController.js");

// Person documents are only ever created through the People path; the general save must not rewrite their rows.
function makeController(storedContentType: string) {
  const rows: Record<string, { id: string; churchId: string; contentType: string; contentId: string; fileName: string; contentPath: string }> = { f1: { id: "f1", churchId: "c1", contentType: storedContentType, contentId: "p1", fileName: "Background check.pdf", contentPath: "https://api.test/content/files/download/f1" } };
  const save = mock.fn(async (f: { id: string }) => f);
  const au = { churchId: "c1", groupIds: [] as string[], checkAccess: (p: string) => p === "contentEdit" };
  const controller = new FileController();
  Object.assign(controller, {
    repos: { file: { load: mock.fn(async (_c: string, id: string) => rows[id]), save, loadTotalBytes: mock.fn(async () => ({ size: 0 })) }, storageProvider: {} },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return { controller, save };
}

const res = {} as express.Response;
const body = [{ id: "f1", contentType: "website", contentId: "", fileName: "renamed.pdf" }];

describe("FileController save and person document rows", () => {
  for (const stored of ["person", "Person"]) {
    it(`refuses a content editor rewriting a stored ${JSON.stringify(stored)} document by id`, async () => {
      const { controller, save } = makeController(stored);
      const result = (await controller.save({ body: JSON.parse(JSON.stringify(body)) } as express.Request, res)) as { status?: number };
      assert.equal(save.mock.callCount(), 0);
      assert.equal(result.status, 401);
    });
  }

  it("still lets a content editor rename a website file", async () => {
    const { controller, save } = makeController("website");
    await controller.save({ body: JSON.parse(JSON.stringify(body)) } as express.Request, res);
    assert.ok(save.mock.callCount() > 0);
  });
});
