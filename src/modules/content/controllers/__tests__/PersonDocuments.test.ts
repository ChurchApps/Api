import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type express from "express";
import type { File, Link } from "../../models/index.js";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", {
  exports: {
    Environment: { contentApi: "https://api.test/content", jwtSecret: "test-secret" },
    Permissions: { content: { edit: "contentEdit" }, people: { view: "peopleView", edit: "peopleEdit" } }
  }
});
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" }, people: { view: "peopleView", edit: "peopleEdit" } } } });
const StorageResolver = { forFile: mock.fn(), forChurch: mock.fn(), forUrl: mock.fn(), publicUrl: mock.fn(), keyFromUrl: mock.fn((u: string) => (u || "").split("?")[0]) };
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver } });
mock.module("../../helpers/ByosAuth.js", { exports: { BYOS_PROVIDERS: ["googledrive", "dropbox", "onedrive"] } });
mock.module("../../helpers/MinistryStuffStorageProvider.js", { exports: { QuotaExceededError: class QuotaExceededError extends Error {} } });
const defaultProvider = { store: mock.fn(async (..._a: unknown[]) => "stored"), remove: mock.fn(async (_key: string): Promise<void> => undefined) };
mock.module("@churchapps/apihelper", {
  exports: {
    EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" },
    StorageProviderFactory: { getDefault: () => defaultProvider },
    inferContentTypeFromKey: mock.fn(() => "application/pdf"),
    resolveMaxUploadBytes: mock.fn((n: number) => n)
  }
});
mock.module("../../helpers/GoogleDriveStorageProvider.js", { exports: { GoogleDriveStorageProvider: class {} } });
mock.module("@aws-sdk/s3-presigned-post", { exports: { createPresignedPost: mock.fn() } });
mock.module("@aws-sdk/s3-request-presigner", { exports: { getSignedUrl: mock.fn() } });
mock.module("@aws-sdk/client-s3", { exports: { S3Client: class {}, PutObjectCommand: class {}, GetObjectCommand: class {} } });

const { FileController } = await import("../FileController.js");
const { LinkController } = await import("../LinkController.js");
const { isPublicDiskFilePath } = await import("../../helpers/PublicFileAccess.js");
const { PersonFileStorage } = await import("../../helpers/PersonFileStorage.js");

type JsonResult = { obj: { error?: string }; status: number };
const req = (r: { body?: unknown; query?: Record<string, string> } = {}) => r as express.Request;
const noRes = {} as express.Response;

const personFile = { id: "pf1", churchId: "c1", contentType: "person", contentId: "per1", fileName: "baptism.pdf", fileType: "application/pdf", externalId: "/c1/files/person/per1/baptism.pdf", contentPath: "https://api.test/content/files/download/pf1" };

function staff(perms: string[]) {
  return { churchId: "c1", groupIds: ["per1"], checkAccess: (p: string) => perms.includes(p) };
}

type StaffUser = ReturnType<typeof staff>;

function makeFileController(opts: { au?: StaffUser; file?: File; files?: File[]; totalBytes?: number } = {}) {
  const repos = {
    file: {
      load: mock.fn(async () => opts.file ?? null),
      loadById: mock.fn(async () => opts.file ?? null),
      loadForContent: mock.fn(async () => opts.files ?? []),
      loadTotalBytes: mock.fn(async () => ({ size: opts.totalBytes ?? 0 })),
      save: mock.fn(async (f: File) => ({ ...f, id: f.id || "new1" })),
      delete: mock.fn(async (): Promise<void> => undefined)
    },
    storageProvider: {}
  };
  const controller = new FileController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: StaffUser) => unknown) => action(opts.au),
    authUser: (): null => null,
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

function resSpy() {
  return { set: mock.fn(), redirect: mock.fn(), send: mock.fn() };
}

beforeEach(() => {
  Object.assign(FileController, { mintedUrlCache: new Map() });
  StorageResolver.forChurch = mock.fn();
  defaultProvider.store.mock.resetCalls();
  defaultProvider.remove.mock.resetCalls();
});

describe("person documents - listing", () => {
  it("rejects a church member without View People", async () => {
    const { controller, repos } = makeFileController({ au: staff(["contentEdit"]), files: [personFile] });
    const result = (await controller.getByContent("person", "per1", req(), noRes)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.file.loadForContent.mock.callCount(), 0);
  });

  it("lists a person's documents for staff with View People", async () => {
    const { controller } = makeFileController({ au: staff(["peopleView"]), files: [personFile] });
    const result = await controller.getByContent("person", "per1", req(), noRes);
    assert.deepEqual(result, [personFile]);
  });

  it("hides a single person document from staff without View People", async () => {
    const { controller } = makeFileController({ au: staff(["contentEdit"]), file: personFile });
    const result = (await controller.get("pf1", req(), noRes)) as JsonResult;
    assert.equal(result.status, 401);
  });
});

describe("person documents - upload", () => {
  const upload = { contentType: "person", contentId: "per1", fileName: "baptism.pdf", fileType: "application/pdf", size: 4, fileContents: "data:application/pdf;base64," + Buffer.from("%PDF").toString("base64") };

  it("rejects a content editor without Edit People", async () => {
    const { controller, repos } = makeFileController({ au: staff(["contentEdit", "peopleView"]) });
    const result = (await controller.save(req({ body: [{ ...upload }] }), noRes)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });

  it("stores the bytes on the default store, never a church's BYOS provider, and points at the private download route", async () => {
    const { controller, repos } = makeFileController({ au: staff(["peopleEdit"]) });
    const result = (await controller.save(req({ body: [{ ...upload }] }), noRes)) as File[];
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
    // toHaveBeenCalledWith(key, type, expect.any(Buffer))
    assert.ok(callArgs(defaultProvider.store).some(a => a.length === 3 && isDeepStrictEqual(a.slice(0, 2), ["/c1/files/person/per1/baptism.pdf", "application/pdf"]) && a[2] instanceof Buffer));
    assert.equal(result[0].contentPath, "https://api.test/content/files/download/new1");
    assert.equal(result[0].externalId, "/c1/files/person/per1/baptism.pdf");
    assert.equal(result[0].fileContents, null);
    assert.ok(repos.file.save.mock.callCount() > 0);
  });

  it("never updates an existing row through a person upload", async () => {
    const { controller, repos } = makeFileController({ au: staff(["peopleEdit"]) });
    await controller.save(req({ body: [{ ...upload, id: "someoneElsesFile" }] }), noRes);
    assert.equal(repos.file.save.mock.calls[0].arguments[0].id, undefined);
  });

  it("rejects a person id that could escape the folder", async () => {
    const { controller } = makeFileController({ au: staff(["peopleEdit"]) });
    const result = (await controller.save(req({ body: [{ ...upload, contentId: "../x" }] }), noRes)) as JsonResult;
    assert.equal(result.status, 400);
  });

  it("caps each person at 100 MB", async () => {
    const { controller } = makeFileController({ au: staff(["peopleEdit"]), totalBytes: 99999999 });
    const result = (await controller.save(req({ body: [{ ...upload }] }), noRes)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "storage_quota_exceeded");
  });

  it("requires Edit People for a presigned person upload", async () => {
    const { controller } = makeFileController({ au: staff(["contentEdit"]) });
    const result = (await controller.getUploadUrl(req({ body: { contentType: "person", contentId: "per1", fileName: "a.pdf", size: 4, mimeType: "application/pdf" } }), noRes)) as JsonResult;
    assert.equal(result.status, 401);
  });
});

describe("person documents - download", () => {
  it("refuses the raw download route without a signed link", async () => {
    const { controller } = makeFileController({ file: personFile });
    const res = resSpy();
    const result = (await controller.download("pf1", req({ query: {} }), res as unknown as express.Response)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(res.redirect.mock.callCount(), 0);
    assert.equal(res.send.mock.callCount(), 0);
  });

  it("only mints a download link for staff with View People", async () => {
    const { controller } = makeFileController({ au: staff(["contentEdit"]), file: personFile });
    const result = (await controller.downloadLink("pf1", req(), noRes)) as JsonResult;
    assert.equal(result.status, 401);
  });

  it("mints a short-lived link that the download route accepts, and rejects a tampered one", async () => {
    const { controller } = makeFileController({ au: staff(["peopleView"]), file: personFile });
    const link = (await controller.downloadLink("pf1", req(), noRes)) as { url: string };
    const url = new URL(link.url);
    assert.equal(url.pathname, "/content/files/download/pf1");
    const exp = url.searchParams.get("exp");
    const sig = url.searchParams.get("sig");
    assert.ok((Number(exp)) > Date.now() / 1000);
    assert.ok((Number(exp)) <= Date.now() / 1000 + 600);

    const tampered = (await controller.download("pf1", req({ query: { exp: String(Number(exp) + 1000), sig } }), resSpy() as unknown as express.Response)) as JsonResult;
    assert.equal(tampered.status, 401);

    const res = resSpy();
    const readLocal = mock.method(PersonFileStorage, "readLocal", () => Buffer.from("%PDF"));
    await controller.download("pf1", req({ query: { exp, sig } }), res as unknown as express.Response);
    assertCalledWith(readLocal, "/c1/files/person/per1/baptism.pdf");
    assertCalledWith(res.set, "Cache-Control", "private, no-store");
    assert.ok(res.send.mock.callCount() > 0);
  });

  it("does not serve person documents from the public disk path", () => {
    assert.equal((isPublicDiskFilePath("/c1/files/person/per1/baptism.pdf")), false);
  });
});

describe("person documents - delete", () => {
  it("requires Edit People, not content edit or group membership", async () => {
    const { controller, repos } = makeFileController({ au: staff(["contentEdit", "peopleView"]), file: personFile });
    const result = (await controller.delete("pf1", req(), noRes)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.file.delete.mock.callCount(), 0);
  });

  it("removes the stored object and the row for Edit People", async () => {
    const { controller, repos } = makeFileController({ au: staff(["peopleEdit"]), file: personFile });
    await controller.delete("pf1", req(), noRes);
    assertCalledWith(defaultProvider.remove, "/c1/files/person/per1/baptism.pdf");
    assertCalledWith(repos.file.delete, "c1", "pf1");
  });
});

describe("person documents - links", () => {
  const personLink = { id: "l1", churchId: "c1", category: "personLink", linkData: "per1", text: "Certificate", url: "https://example.org/cert" };
  const navLink = { id: "l2", churchId: "c1", category: "website", text: "Home", url: "/" };

  function makeLinkController(opts: { au?: StaffUser; link?: Partial<Link>; links?: Partial<Link>[] } = {}) {
    const repos = {
      link: {
        load: mock.fn(async () => opts.link ?? null),
        loadAll: mock.fn(async () => opts.links ?? []),
        loadByCategory: mock.fn(async () => opts.links ?? []),
        loadByCategoryAndData: mock.fn(async () => opts.links ?? []),
        save: mock.fn(async (l: Link) => ({ ...l, id: l.id || "nl1" })),
        sort: mock.fn(async (): Promise<void> => undefined),
        delete: mock.fn(async (): Promise<void> => undefined),
        convertToModel: (_c: string, d: unknown) => d,
        convertAllToModel: (_c: string, d: unknown) => d
      }
    };
    const controller = new LinkController();
    Object.assign(controller, {
      repos,
      actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: StaffUser) => unknown) => action(opts.au),
      json: (obj: unknown, status: number) => ({ obj, status }),
      bumpSiteCache: mock.fn()
    });
    return { controller, repos };
  }

  it("never lists person links anonymously", async () => {
    const { controller } = makeLinkController({ links: [personLink, navLink] });
    assert.deepEqual((await controller.loadAnon("c1", req({ query: { category: "personLink" } }), noRes)), []);
    assert.deepEqual((await controller.loadAnon("c1", req({ query: {} }), noRes)), [navLink]);
  });

  it("lists one person's links only for View People", async () => {
    const denied = makeLinkController({ au: staff(["contentEdit"]), links: [personLink] });
    assert.equal((((await denied.controller.loadAll(req({ query: { category: "personLink", linkData: "per1" } }), noRes)) as JsonResult).status), 401);
    const allowed = makeLinkController({ au: staff(["peopleView"]), links: [personLink] });
    assert.deepEqual((await allowed.controller.loadAll(req({ query: { category: "personLink", linkData: "per1" } }), noRes)), [personLink]);
    assertCalledWith(allowed.repos.link.loadByCategoryAndData, "c1", "personLink", "per1");
  });

  it("adds and deletes person links with Edit People only", async () => {
    const editor = makeLinkController({ au: staff(["contentEdit"]), link: personLink });
    assert.equal((((await editor.controller.save(req({ body: [{ category: "personLink", linkData: "per1", text: "x", url: "https://x" }] }), noRes)) as JsonResult).status), 401);
    assert.equal((((await editor.controller.delete("l1", req(), noRes)) as JsonResult).status), 401);
    assert.equal(editor.repos.link.delete.mock.callCount(), 0);

    const people = makeLinkController({ au: staff(["peopleEdit"]), link: personLink });
    const saved = (await people.controller.save(req({ body: [{ category: "personLink", linkData: "per1", text: "x", url: "https://x" }] }), noRes)) as Link[];
    assert.equal(saved[0].id, "nl1");
    await people.controller.delete("l1", req(), noRes);
    assertCalledWith(people.repos.link.delete, "c1", "l1");
  });
});
