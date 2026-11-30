import "reflect-metadata";
import express from "express";
jest.mock("../ContentBaseController", () => ({ ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../../../shared/helpers/index", () => ({ Environment: { contentApi: "https://api.test/content" }, Permissions: { people: { view: "peopleView", edit: "peopleEdit" }, content: { edit: "contentEdit" } } }));
jest.mock("../../helpers/StorageResolver", () => ({ StorageResolver: { forFile: jest.fn(), forChurch: jest.fn(), forUrl: jest.fn(), publicUrl: jest.fn(), keyFromUrl: jest.fn() } }));
jest.mock("../../helpers/ByosAuth", () => ({ BYOS_PROVIDERS: [] }));
jest.mock("../../helpers/MinistryStuffStorageProvider", () => ({ QuotaExceededError: class QuotaExceededError extends Error {} }));
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" }, inferContentTypeFromKey: jest.fn(), resolveMaxUploadBytes: jest.fn((n: number) => n) }));
jest.mock("../../helpers/GoogleDriveStorageProvider", () => ({ GoogleDriveStorageProvider: class {} }));
jest.mock("@aws-sdk/s3-presigned-post", () => ({ createPresignedPost: jest.fn() }));
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: class {} }));

import { FileController } from "../FileController.js";

// The files table compares contentType case-insensitively, so "Person" matches the staff-only rows.
function makeController(canView: boolean) {
  const loadForContent = jest.fn(async () => [{ id: "f1", churchId: "c1", contentType: "person", contentId: "p1", fileName: "Background check.pdf" }]);
  const au = { churchId: "c1", checkAccess: () => canView };
  const controller = new FileController();
  Object.assign(controller, { repos: { file: { loadForContent } }, actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au) });
  return controller;
}

const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

describe("FileController person documents", () => {
  it.each(["Person", "PERSON", "person "])("refuses to list person documents for contentType %j without People View", async (contentType) => {
    const result = (await makeController(false).getByContent(contentType, "p1", req, res)) as { status?: number } | unknown[];
    expect(Array.isArray(result) ? result.length : (result as { status?: number }).status).toBe(401);
  });

  it("still lists them for People View", async () => {
    const result = (await makeController(true).getByContent("Person", "p1", req, res)) as unknown[];
    expect(result).toHaveLength(1);
  });
});
