import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const mockEnvironment = { fileStore: "S3" };
mock.module("../../helpers/index.js", { exports: { Environment: mockEnvironment, Permissions: { content: { edit: "contentEdit" } } } });
// Stub the apihelper symbols GalleryController uses.
const AwsHelper = { S3PresignedUrl: mock.fn(async (key: string) => ({ key, url: "https://s3.test/upload" })) };
const FileStorageHelper = { list: mock.fn(async (_p?: string): Promise<string[]> => ["c1/gallery/0/1.jpg"]), remove: mock.fn(async (_k?: string) => {}), store: mock.fn(async (_k?: string, _t?: string, _b?: Buffer) => {}) };
mock.module("@churchapps/apihelper", { exports: { AwsHelper, FileStorageHelper } });

const { GalleryController } = await import("../GalleryController.js");

// Either a successful payload (key / images) or the json(obj, status) stub's error shape.
type GalleryResult = { key?: string; images?: string[]; obj?: unknown; status?: number };

interface ControllerOpts {
  groupIds?: string[];
  leaderGroupIds?: string[];
  access?: string[];
}

function makeController(opts: ControllerOpts = {}) {
  const au = {
    churchId: "c1",
    groupIds: opts.groupIds ?? [],
    leaderGroupIds: opts.leaderGroupIds ?? [],
    checkAccess: (perm: string) => (opts.access ?? []).includes(perm)
  };
  const controller = new GalleryController();
  Object.assign(controller, {
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, au };
}

beforeEach(() => {
  mockEnvironment.fileStore = "S3";
  FileStorageHelper.store.mock.resetCalls();
  AwsHelper.S3PresignedUrl.mock.resetCalls();
  FileStorageHelper.list.mock.resetCalls();
  FileStorageHelper.remove.mock.resetCalls();
});

describe("GalleryController.getUploadUrl", () => {
  // Prod 2026-11-24: a request with no fileName reached path.basename(undefined) and answered 500.
  it("answers 400 when fileName or folder is missing", async () => {
    const { controller } = makeController({ access: ["contentEdit"] });
    const noName = (await controller.getUploadUrl({ body: { folder: "0" } } as express.Request, {} as express.Response)) as GalleryResult;
    const noFolder = (await controller.getUploadUrl({ body: { fileName: "1.jpg" } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(noName.status, 400);
    assert.equal(noFolder.status, 400);
    assert.equal(AwsHelper.S3PresignedUrl.mock.callCount(), 0);
  });

  it("issues a presigned url for a content admin", async () => {
    const { controller } = makeController({ access: ["contentEdit"] });
    const result = (await controller.getUploadUrl({ body: { folder: "0", fileName: "1.jpg" } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.key, "c1/gallery/0/1.jpg");
  });

  // A group leader can already create and edit their group's calendar events (EventController.save
  // allows leaderGroupIds), so the "Insert Image" button in the event description editor must work
  // for them too instead of 401ing into a misleading "API may not be available" alert.
  it("issues a presigned url for a group leader without content.edit", async () => {
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.getUploadUrl({ body: { folder: "0", fileName: "1.jpg" } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.notEqual(result.status, 401);
    assert.match(result.key, /^c1\/gallery\/0\/1-[0-9a-f]{12}\.jpg$/);
  });

  it("rejects non-image uploads from a group leader", async () => {
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.getUploadUrl({ body: { folder: "0", fileName: "x.html" } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 400);
  });

  it("rejects a plain member who leads no groups", async () => {
    const { controller } = makeController({ groupIds: ["g1"] });
    const result = (await controller.getUploadUrl({ body: { folder: "0", fileName: "1.jpg" } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 401);
    assert.equal(AwsHelper.S3PresignedUrl.mock.callCount(), 0);
  });
});

describe("GalleryController.getAll", () => {
  it("lists gallery images for a group leader without content.edit", async () => {
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.getAll("0", {} as express.Request, {} as express.Response)) as GalleryResult;
    assert.notEqual(result.status, 401);
    assert.deepEqual(result.images, ["c1/gallery/0/1.jpg"]);
  });

  // The disk store lists bare file names where S3 lists full keys; the dialog builds image urls from full keys.
  it("returns full keys when the disk store lists bare file names", async () => {
    FileStorageHelper.list.mock.mockImplementationOnce(async () => ["1.png"]);
    const { controller } = makeController({ access: ["contentEdit"] });
    const result = (await controller.getAll("1.78", {} as express.Request, {} as express.Response)) as GalleryResult;
    assert.deepEqual(result.images, ["c1/gallery/1.78/1.png"]);
  });

  it("rejects a plain member who leads no groups", async () => {
    const { controller } = makeController({});
    const result = (await controller.getAll("0", {} as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 401);
  });
});

describe("GalleryController.delete", () => {
  // Deleting from the shared church gallery stays admin-only - a leader uploading for their own
  // event should not be able to remove a website admin's images.
  it("rejects a group leader without content.edit", async () => {
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.delete("0", "1.jpg", {} as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 401);
    assert.equal(FileStorageHelper.remove.mock.callCount(), 0);
  });

  it("allows a content admin", async () => {
    const { controller } = makeController({ access: ["contentEdit"] });
    await controller.delete("0", "1.jpg", {} as express.Request, {} as express.Response);
    assertCalledWith(FileStorageHelper.remove, "c1/gallery/0/1.jpg");
  });
});

// Self-hosted installs store files on disk, where there is no presigned S3 slot to hand back, so the
// gallery dialog posts the image itself.
describe("GalleryController.upload", () => {
  const png = "data:image/png;base64," + Buffer.from("png-bytes").toString("base64");

  it("stores the image on disk for a content admin", async () => {
    mockEnvironment.fileStore = "disk";
    const { controller } = makeController({ access: ["contentEdit"] });
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "1.png", contentType: "image/png", fileContents: png } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.key, "c1/gallery/1.78/1.png");
    assertCalledWith(FileStorageHelper.store, "c1/gallery/1.78/1.png", "image/png", Buffer.from("png-bytes"));
  });

  it("gives a group leader an unguessable name", async () => {
    mockEnvironment.fileStore = "disk";
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "1.png", contentType: "image/png", fileContents: png } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.match(result.key, /^c1\/gallery\/1\.78\/1-[0-9a-f]{12}\.png$/);
  });

  it("rejects non-image uploads from a group leader", async () => {
    mockEnvironment.fileStore = "disk";
    const { controller } = makeController({ leaderGroupIds: ["g1"] });
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "x.svg", contentType: "image/svg+xml", fileContents: png } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 400);
    assert.equal(FileStorageHelper.store.mock.callCount(), 0);
  });

  it("rejects an image over 25 MB, like file uploads", async () => {
    mockEnvironment.fileStore = "disk";
    const { controller } = makeController({ access: ["contentEdit"] });
    const big = "data:image/png;base64," + Buffer.alloc(26 * 1024 * 1024).toString("base64");
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "1.png", contentType: "image/png", fileContents: big } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 400);
    assert.equal(FileStorageHelper.store.mock.callCount(), 0);
  });

  it("rejects a plain member who leads no groups", async () => {
    mockEnvironment.fileStore = "disk";
    const { controller } = makeController({ groupIds: ["g1"] });
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "1.png", contentType: "image/png", fileContents: png } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 401);
  });

  it("is not used when files live in S3", async () => {
    const { controller } = makeController({ access: ["contentEdit"] });
    const result = (await controller.upload({ body: { folder: "1.78", fileName: "1.png", contentType: "image/png", fileContents: png } } as express.Request, {} as express.Response)) as GalleryResult;
    assert.equal(result.status, 400);
    assert.equal(FileStorageHelper.store.mock.callCount(), 0);
  });
});
