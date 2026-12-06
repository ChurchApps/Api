import "reflect-metadata";
import express from "express";
jest.mock("../ContentBaseController", () => ({ ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../../../shared/helpers/index", () => ({ Environment: { contentApi: "https://api.test/content" }, Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } }));
jest.mock("../../helpers/StorageResolver", () => ({ StorageResolver: { forFile: jest.fn(), forChurch: jest.fn(async () => ({ name: "disk", provider: { store: jest.fn(), remove: jest.fn() } })), forUrl: jest.fn(() => ({ provider: { remove: jest.fn() } })), publicUrl: jest.fn(() => "https://cdn.test/x"), keyFromUrl: jest.fn(() => "k") } }));
jest.mock("../../helpers/ByosAuth", () => ({ BYOS_PROVIDERS: [] }));
jest.mock("../../helpers/MinistryStuffStorageProvider", () => ({ QuotaExceededError: class QuotaExceededError extends Error {} }));
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" }, inferContentTypeFromKey: jest.fn(), resolveMaxUploadBytes: jest.fn((n: number) => n) }));
jest.mock("../../helpers/GoogleDriveStorageProvider", () => ({ GoogleDriveStorageProvider: class {} }));
jest.mock("@aws-sdk/s3-presigned-post", () => ({ createPresignedPost: jest.fn() }));
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: class {} }));

import { FileController } from "../FileController.js";

// Person documents are only ever created through the People path; the general save must not rewrite their rows.
function makeController(storedContentType: string) {
  const rows: Record<string, { id: string; churchId: string; contentType: string; contentId: string; fileName: string; contentPath: string }> = { f1: { id: "f1", churchId: "c1", contentType: storedContentType, contentId: "p1", fileName: "Background check.pdf", contentPath: "https://api.test/content/files/download/f1" } };
  const save = jest.fn(async (f: { id: string }) => f);
  const au = { churchId: "c1", groupIds: [] as string[], checkAccess: (p: string) => p === "contentEdit" };
  const controller = new FileController();
  Object.assign(controller, {
    repos: { file: { load: jest.fn(async (_c: string, id: string) => rows[id]), save, loadTotalBytes: jest.fn(async () => ({ size: 0 })) }, storageProvider: {} },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return { controller, save };
}

const res = {} as express.Response;
const body = [{ id: "f1", contentType: "website", contentId: "", fileName: "renamed.pdf" }];

describe("FileController save and person document rows", () => {
  it.each(["person", "Person"])("refuses a content editor rewriting a stored %j document by id", async (stored) => {
    const { controller, save } = makeController(stored);
    const result = (await controller.save({ body: JSON.parse(JSON.stringify(body)) } as express.Request, res)) as { status?: number };
    expect(save).not.toHaveBeenCalled();
    expect(result.status).toBe(401);
  });

  it("still lets a content editor rename a website file", async () => {
    const { controller, save } = makeController("website");
    await controller.save({ body: JSON.parse(JSON.stringify(body)) } as express.Request, res);
    expect(save).toHaveBeenCalled();
  });
});
