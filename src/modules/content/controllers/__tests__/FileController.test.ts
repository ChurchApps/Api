import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { File } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, callArgs } from "../../../../__tests__/assertHelpers.js";

// Loosely typed so tests can give each one any implementation.
const looseFn = () => mock.fn((..._args: unknown[]): unknown => undefined);
const StorageResolver = { forFile: looseFn(), forChurch: looseFn(), forUrl: looseFn(), publicUrl: looseFn(), keyFromUrl: mock.fn((u: string) => (u || "").split("?")[0]) };
class GoogleDriveStorageProvider {
  getUploadUrl = mock.fn(async (..._args: unknown[]) => ({ url: "create" }));
  getReplaceUploadUrl = mock.fn(async (..._args: unknown[]) => ({ url: "replace" }));
  getKeyedFileInfo = mock.fn(async (..._args: unknown[]): Promise<{ url: string; md5: string | null; modified: string | null; size: number | null } | null> => null);
}
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Environment: { contentApi: "https://api.test/content" }, Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../../helpers/StorageResolver.js", { exports: { StorageResolver } });
mock.module("../../helpers/ByosAuth.js", { exports: { BYOS_PROVIDERS: ["googledrive", "dropbox", "onedrive"] } });
mock.module("../../helpers/MinistryStuffStorageProvider.js", { exports: { QuotaExceededError: class QuotaExceededError extends Error {} } });
// Stub the apihelper symbols FileController and PersonFileStorage use.
mock.module("@churchapps/apihelper", {
  exports: {
    EnvironmentBase: { fileStore: "disk", s3Bucket: "bucket" },
    inferContentTypeFromKey: mock.fn(() => "application/octet-stream"),
    resolveMaxUploadBytes: mock.fn((n: number) => n),
    StorageProviderFactory: {}
  }
});
mock.module("../../helpers/GoogleDriveStorageProvider.js", { exports: { GoogleDriveStorageProvider } });
mock.module("@aws-sdk/s3-presigned-post", { exports: { createPresignedPost: mock.fn() } });
mock.module("@aws-sdk/client-s3", { exports: { S3Client: class {}, GetObjectCommand: class {}, PutObjectCommand: class {} } });

const { FileController } = await import("../FileController.js");

type JsonResult = { obj: unknown; status: number };

interface TestAu {
  churchId: string;
  checkAccess?: () => boolean;
  groupIds?: string[];
}

interface ControllerOpts {
  file?: File;
  totalBytes?: number;
  au?: TestAu;
  checkAccess?: boolean;
}

function makeController(opts: ControllerOpts = {}) {
  const repos = {
    file: {
      loadById: mock.fn(async () => opts.file ?? null),
      loadTotalBytes: mock.fn(async () => ({ size: opts.totalBytes ?? 0 })),
      save: mock.fn(async (f: File) => f)
    },
    storageProvider: {}
  };
  const au: TestAu = opts.au ?? { churchId: "c1", checkAccess: () => opts.checkAccess ?? true, groupIds: [] };
  const controller = new FileController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestAu) => unknown) => action(au),
    authUser: () => ("au" in opts ? opts.au : null),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, au };
}

function resSpy() {
  return { set: mock.fn(), redirect: mock.fn() };
}

beforeEach(() => {
  (FileController as unknown as { mintedUrlCache: Map<string, unknown> }).mintedUrlCache = new Map();
  StorageResolver.forFile = looseFn();
});

describe("FileController.download", () => {
  it("returns 404 when the file is missing", async () => {
    const { controller, repos } = makeController();
    const res = resSpy();
    const result = await controller.download("missing", {} as express.Request, res as unknown as express.Response);
    assert.equal((result as JsonResult).status, 404);
    assertCalledWith(repos.file.loadById, "missing");
    assert.equal(res.redirect.mock.callCount(), 0);
  });

  it("rejects anonymous download of a private file", async () => {
    const { controller } = makeController({ file: { id: "f1", churchId: "c1", contentType: "group", contentPath: "https://drive.example/x" } });
    const res = resSpy();
    const result = await controller.download("f1", {} as express.Request, res as unknown as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(res.redirect.mock.callCount(), 0);
    assert.equal(StorageResolver.forFile.mock.callCount(), 0);
  });

  it("rejects cross-church download of a private file", async () => {
    const { controller } = makeController({
      file: { id: "f1", churchId: "c1", contentType: "group", provider: "googledrive", externalId: "ext1" },
      au: { churchId: "other" }
    });
    const res = resSpy();
    const result = await controller.download("f1", {} as express.Request, res as unknown as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(res.redirect.mock.callCount(), 0);
    assert.equal(StorageResolver.forFile.mock.callCount(), 0);
  });

  it("lets same-church auth download a private file", async () => {
    const { controller } = makeController({
      file: { id: "f1", churchId: "c1", contentType: "group", contentPath: "https://files.test/private.pdf" },
      au: { churchId: "c1" }
    });
    const res = resSpy();
    await controller.download("f1", {} as express.Request, res as unknown as express.Response);
    assertCalledWith(res.set, "Cache-Control", "private, no-store");
    assertCalledWith(res.redirect, 302, "https://files.test/private.pdf");
  });

  it("mints a provider URL for same-church auth on a private BYOS file", async () => {
    StorageResolver.forFile.mock.mockImplementation(async () => ({ provider: { getDownloadUrl: mock.fn(async () => "https://drive.example/minted") } }));
    const { controller } = makeController({
      file: { id: "f1", churchId: "c1", contentType: "groupLeader", provider: "googledrive", externalId: "ext1" },
      au: { churchId: "c1" }
    });
    const res = resSpy();
    await controller.download("f1", {} as express.Request, res as unknown as express.Response);
    assert.ok(StorageResolver.forFile.mock.callCount() > 0);
    assertCalledWith(res.redirect, 302, "https://drive.example/minted");
  });

  it("allows anonymous download of a website file", async () => {
    const { controller } = makeController({ file: { id: "w1", churchId: "c1", contentType: "website", contentPath: "https://cdn.test/logo.png" } });
    const res = resSpy();
    await controller.download("w1", {} as express.Request, res as unknown as express.Response);
    assertCalledWith(res.set, "Cache-Control", "public, max-age=300");
    assertCalledWith(res.redirect, 302, "https://cdn.test/logo.png");
  });

  it("mints a provider URL for an anonymous website file", async () => {
    StorageResolver.forFile.mock.mockImplementation(async () => ({ provider: { getDownloadUrl: mock.fn(async () => "https://drive.example/public") } }));
    const { controller } = makeController({ file: { id: "w1", churchId: "c1", contentType: "website", provider: "dropbox", externalId: "ext1" } });
    const res = resSpy();
    await controller.download("w1", {} as express.Request, res as unknown as express.Response);
    assertCalledWith(res.redirect, 302, "https://drive.example/public");
  });
});

function makeWriteController() {
  const repos = {
    file: { loadTotalBytes: mock.fn(async () => ({ size: 0 })), save: mock.fn(async (f: File) => f), load: mock.fn(), delete: mock.fn() },
    storageProvider: {}
  };
  const controller = new FileController();
  const au: TestAu = { churchId: "c1", checkAccess: () => true, groupIds: [] };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestAu) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("FileController arrangement audio guards", () => {
  beforeEach(() => {
    StorageResolver.forChurch = looseFn();
  });

  it("rejects WAV on save", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "audio/wav", size: 1000, fileName: "click.wav" }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "unsupported_audio_format" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
  });

  it("rejects an oversized arrangement file on save", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "audio/mpeg", size: 26214401, fileName: "mix.mp3" }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "file_too_large" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
  });

  it("rejects WAV on getUploadUrl", async () => {
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "click.wav", mimeType: "audio/wav", size: 1000 } } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "unsupported_audio_format" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
  });

  it("rejects an oversized arrangement file on getUploadUrl", async () => {
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "mix.mp3", mimeType: "audio/mpeg", size: 26214401 } } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "file_too_large" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
  });

  it("caps omitted arrangement size at 25MB when minting a presign", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller, repos } = makeWriteController();
    await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "mix.mp3", mimeType: "audio/mpeg" } } as express.Request, {} as express.Response);
    assertCalledWith(repos.file.loadTotalBytes, "c1", "arrangement", "a1");
    assertCalledWith(getUploadUrl, "/c1/files/arrangement/a1/mix.mp3", "audio/mpeg", 26214400);
  });

  it("does not apply arrangement MIME rules to website files", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "website", contentId: "", fileName: "chart.pdf", mimeType: "application/pdf", size: 1000 } } as express.Request, {} as express.Response);
    assert.notEqual((result as JsonResult | undefined)?.status, 400);
    assert.ok(getUploadUrl.mock.callCount() > 0);
  });
});

describe("FileController arrangement chart PDFs", () => {
  const pdfData = (text: string) => "data:application/pdf;base64," + Buffer.from(text).toString("base64");

  beforeEach(() => {
    StorageResolver.forChurch = looseFn();
    StorageResolver.publicUrl.mock.mockImplementation(() => "https://cdn.test/chart.pdf");
  });

  it("stores a real PDF on an arrangement and counts its decoded size", async () => {
    const store = mock.fn(async () => "k");
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { store } }));
    const { controller, repos } = makeWriteController();
    const contents = pdfData("%PDF-1.7\n%chart");
    await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 1, fileName: "chart.pdf", fileContents: contents }] } as express.Request, {} as express.Response);
    assertCalledWith(repos.file.loadTotalBytes, "c1", "arrangement", "a1");
    assert.ok(callArgs(store).some((a) => a.length === 3 && a[0] === "/c1/files/arrangement/a1/chart.pdf" && a[1] === "application/pdf" && a[2] instanceof Buffer));
    assertCalledWithMatching(repos.file.save, { fileType: "application/pdf", size: 15 });
  });

  // Prod 2026-11-24: POST /content/files with raw base64 (no "data:...;base64," prefix) hit Buffer.from(undefined) and answered 500.
  it("stores raw base64 contents that have no data-url prefix", async () => {
    const store = mock.fn(async () => "k");
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { store } }));
    const { controller, repos } = makeWriteController();
    const contents = Buffer.from("%PDF-1.7\n%chart").toString("base64");
    await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 1, fileName: "chart.pdf", fileContents: contents }] } as express.Request, {} as express.Response);
    assertCalledWith(store, "/c1/files/arrangement/a1/chart.pdf", "application/pdf", Buffer.from("%PDF-1.7\n%chart"));
    assertCalledWithMatching(repos.file.save, { size: 15 });
  });

  it("rejects a file declared as PDF whose bytes are not a PDF", async () => {
    const { controller, repos } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 20, fileName: "chart.pdf", fileContents: pdfData("<html><script>x</script>") }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "invalid_pdf" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });

  it("rejects a PDF registered without inline bytes", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 20, fileName: "chart.pdf" }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "invalid_pdf" }, status: 400 });
  });

  it("rejects a PDF without a .pdf name", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 20, fileName: "chart.html", fileContents: pdfData("%PDF-1.7") }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "invalid_pdf" }, status: 400 });
  });

  it("rejects an oversized PDF by declared size", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 4194305, fileName: "chart.pdf", fileContents: pdfData("%PDF-1.7") }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "pdf_too_large" }, status: 400 });
  });

  it("rejects an oversized PDF by decoded size when the declared size lies", async () => {
    const { controller } = makeWriteController();
    const big = "%PDF-1.7\n" + "x".repeat(4194304);
    const result = await controller.save({ body: [{ contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 10, fileName: "chart.pdf", fileContents: pdfData(big) }] } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "pdf_too_large" }, status: 400 });
    assert.equal(StorageResolver.forChurch.mock.callCount(), 0);
  });

  it("checks every arrangement file in the batch, not only the first", async () => {
    const { controller } = makeWriteController();
    const result = await controller.save({
      body: [
        { contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 10, fileName: "a.pdf", fileContents: pdfData("%PDF-1.7") },
        { contentType: "arrangement", contentId: "a1", fileType: "application/pdf", size: 10, fileName: "b.pdf", fileContents: pdfData("GIF89a") }
      ]
    } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "invalid_pdf" }, status: 400 });
  });

  it("declines to presign an arrangement PDF so it is sent inline", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "chart.pdf", mimeType: "application/pdf", size: 1000 } } as express.Request, {} as express.Response);
    assert.deepEqual(result, {});
    assert.equal(getUploadUrl.mock.callCount(), 0);
  });

  it("rejects an oversized PDF on getUploadUrl", async () => {
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "chart.pdf", mimeType: "application/pdf", size: 4194305 } } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "pdf_too_large" }, status: 400 });
  });

  it("still rejects other document types on an arrangement", async () => {
    const { controller } = makeWriteController();
    const result = await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "chart.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 1000 } } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { error: "unsupported_audio_format" }, status: 400 });
  });

  it("still presigns arrangement audio as before", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller } = makeWriteController();
    await controller.getUploadUrl({ body: { contentType: "arrangement", contentId: "a1", fileName: "mix.mp3", mimeType: "audio/mpeg", size: 1000 } } as express.Request, {} as express.Response);
    assertCalledWith(getUploadUrl, "/c1/files/arrangement/a1/mix.mp3", "audio/mpeg", 1000);
  });

  it("does not require PDF bytes for PDFs on other content types", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller } = makeWriteController();
    await controller.getUploadUrl({ body: { contentType: "website", contentId: "", fileName: "bulletin.pdf", mimeType: "application/pdf", size: 1000 } } as express.Request, {} as express.Response);
    assert.ok(getUploadUrl.mock.callCount() > 0);
  });
});

describe("FileController.save group-member authorization", () => {
  const groupAu = { churchId: "c1", checkAccess: () => false, groupIds: ["g1"] };

  it("rejects when any file in the batch targets a group the caller is not in", async () => {
    const { controller, repos } = makeController({ au: groupAu });
    const result = await controller.save({ body: [{ contentType: "group", contentId: "g1" }, { contentType: "group", contentId: "g2" }] } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });

  it("rejects re-pointing an existing file that belongs to another group", async () => {
    const { controller, repos } = makeController({ au: groupAu });
    Object.assign(repos.file, { load: mock.fn(async (): Promise<File> => ({ id: "f9", churchId: "c1", contentType: "group", contentId: "g2" })) });
    const result = await controller.save({ body: [{ id: "f9", contentType: "group", contentId: "g1" }] } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });
});

describe("FileController group-member upload hardening", () => {
  const groupAu = { churchId: "c1", checkAccess: () => false, groupIds: ["g1"] };

  it("rejects group members presigning outside the group content type", async () => {
    const { controller } = makeController({ au: groupAu });
    const result = await controller.getUploadUrl({ body: { contentType: "website", contentId: "g1", fileName: "x.pdf", mimeType: "application/pdf" } } as express.Request, {} as express.Response);
    assert.equal((result as JsonResult).status, 401);
  });

  it("downgrades active MIME types for group members", async () => {
    const getUploadUrl = mock.fn(async () => ({ url: "https://s3.example/post" }));
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { getUploadUrl } }));
    const { controller } = makeController({ au: groupAu });
    await controller.getUploadUrl({ body: { contentType: "group", contentId: "g1", fileName: "x.html", mimeType: "text/html", size: 10 } } as express.Request, {} as express.Response);
    assertCalledWith(getUploadUrl, "/c1/files/group/g1/x.html", "application/octet-stream", 10);
  });

  it("records the decoded size of inline uploads", async () => {
    const store = mock.fn(async () => "k");
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: { store } }));
    StorageResolver.publicUrl.mock.mockImplementation(() => "https://cdn.test/x");
    const { controller, repos } = makeController({ au: groupAu });
    await controller.save({ body: [{ contentType: "group", contentId: "g1", fileName: "a.txt", fileType: "image/svg+xml", size: 1, fileContents: "data:text/plain;base64,QUJDRA==" }] } as express.Request, {} as express.Response);
    assertCalledWithMatching(repos.file.save, { size: 4, fileType: "application/octet-stream" });
  });
});

describe("FileController FreeShow sync on Google Drive", () => {
  const groupAu = { churchId: "c1", checkAccess: () => false, groupIds: ["g1"] };
  const useDrive = () => {
    // The mocked class ignores its constructor args.
    const provider = new GoogleDriveStorageProvider();
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "googledrive", provider }));
    return provider;
  };

  it("presigns sync zips as a replace of the keyed Drive file", async () => {
    const provider = useDrive();
    const { controller } = makeController({ au: groupAu });
    const result = await controller.getUploadUrl({ body: { contentType: "group", contentId: "g1", fileName: "current.zip", mimeType: "application/zip", size: 10 }, headers: { origin: "https://admin.b1.church" } } as express.Request, {} as express.Response);
    assert.deepEqual(result, { url: "replace" });
    assertCalledWith(provider.getReplaceUploadUrl, "/c1/files/group/g1/current.zip", "application/zip", 10, { origin: "https://admin.b1.church" });
    assert.equal(provider.getUploadUrl.mock.callCount(), 0);
  });

  it("still creates new Drive files for other group uploads", async () => {
    const provider = useDrive();
    const { controller } = makeController({ au: groupAu });
    await controller.getUploadUrl({ body: { contentType: "group", contentId: "g1", fileName: "notes.zip", mimeType: "application/zip", size: 10 }, headers: { origin: "https://admin.b1.church" } } as express.Request, {} as express.Response);
    assertCalledWith(provider.getUploadUrl, "/c1/files/group/g1/notes.zip", "application/zip", 10, { origin: "https://admin.b1.church" });
    assert.equal(provider.getReplaceUploadUrl.mock.callCount(), 0);
  });

  it("reports the Drive location and change markers of a sync zip", async () => {
    const provider = useDrive();
    provider.getKeyedFileInfo.mock.mockImplementation(async () => ({ url: "https://drive/x", md5: "abc", modified: "2026-11-16T00:00:00Z", size: 5 }));
    const { controller } = makeController({ au: groupAu });
    const result = await controller.syncFileInfo("g1", "current.zip", {} as express.Request, {} as express.Response);
    assertCalledWith(provider.getKeyedFileInfo, "/c1/files/group/g1/current.zip");
    assert.deepEqual(result, { external: true, url: "https://drive/x", md5: "abc", modified: "2026-11-16T00:00:00Z", size: 5 });
  });

  it("reports external with no url before the first Drive upload", async () => {
    useDrive();
    const { controller } = makeController({ au: groupAu });
    assert.deepEqual(await controller.syncFileInfo("g1", "previous.zip", {} as express.Request, {} as express.Response), { external: true });
  });

  it("points non-Drive churches at the platform content host", async () => {
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: "churchapps", provider: {} }));
    const { controller } = makeController({ au: groupAu });
    assert.deepEqual(await controller.syncFileInfo("g1", "current.zip", {} as express.Request, {} as express.Response), { external: false });
  });

  it("rejects other file names and teams the caller is not on", async () => {
    useDrive();
    const { controller } = makeController({ au: groupAu });
    assert.equal(((await controller.syncFileInfo("g1", "other.zip", {} as express.Request, {} as express.Response)) as JsonResult).status, 400);
    assert.equal(((await controller.syncFileInfo("g2", "current.zip", {} as express.Request, {} as express.Response)) as JsonResult).status, 401);
  });
});

describe("FileController.save body shape", () => {
  // Prod 2026-12-02/03: POST /content/files with a single object (not an array) answered 500 from req.body.filter.
  it("answers 400 when the body is a single file object instead of an array", async () => {
    const { controller, repos } = makeController();
    const result = (await controller.save({ body: { contentType: "website", contentId: "c1", fileName: "a.png", fileType: "image/png" } } as unknown as express.Request, {} as express.Response)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });

  it("answers 400 for an empty array", async () => {
    const { controller, repos } = makeController();
    const result = (await controller.save({ body: [] } as unknown as express.Request, {} as express.Response)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.file.save.mock.callCount(), 0);
  });
});

describe("FileController registered uploads", () => {
  const save = async (provider: string, file: File, existing?: File, used = false) => {
    const { controller, repos } = makeWriteController();
    const remove = mock.fn();
    const confirmUpload = mock.fn();
    Object.assign(repos.file, { load: mock.fn(async () => existing), isExternalIdUsed: mock.fn(async () => used) });
    StorageResolver.forChurch = looseFn();
    StorageResolver.forChurch.mock.mockImplementation(async () => ({ name: provider, provider: { confirmUpload, remove } }));
    StorageResolver.forFile = looseFn();
    StorageResolver.forFile.mock.mockImplementation(async () => ({ name: provider, provider: { remove } }));
    const result = await controller.save({ body: [file] } as express.Request, {} as express.Response);
    return { result: result as JsonResult & File[], repos, remove, confirmUpload };
  };
  const upload = (externalId: string, extra: File = {}): File => ({ contentType: "group", contentId: "g1", fileName: "a.pdf", size: 5, externalId, ...extra });

  it("refuses a path that is not the one this upload was given", async () => {
    const t = await save("dropbox", upload("/c1/files/formSubmission/s1/secret.pdf"));
    assert.equal(t.result.status, 400);
    assert.equal(t.confirmUpload.mock.callCount(), 0);
    assert.equal(t.repos.file.save.mock.callCount(), 0);
  });

  it("registers the path this upload was given", async () => {
    const t = await save("dropbox", upload("/c1/files/group/g1/a.pdf", { size: -500 }));
    assertCalledWithMatching(t.repos.file.save, { provider: "dropbox", externalId: "/c1/files/group/g1/a.pdf", size: 0 });
  });

  it("refuses a Drive id that belongs to another file, and keeps the old bytes", async () => {
    const existing: File = { id: "f1", churchId: "c1", contentType: "group", contentId: "g1", provider: "googledrive", externalId: "own1" };
    const t = await save("googledrive", upload("someoneElses", { id: "f1" }), existing, true);
    assert.equal(t.result.status, 400);
    assert.equal(t.remove.mock.callCount(), 0);
  });

  it("accepts a new Drive id, and a rename that repeats the stored one", async () => {
    assertCalledWithMatching((await save("googledrive", upload("new1"))).repos.file.save, { externalId: "new1" });
    const existing: File = { id: "f1", churchId: "c1", contentType: "group", contentId: "g1", provider: "dropbox", externalId: "/c1/files/group/g1/old.pdf" };
    assertCalledWithMatching((await save("dropbox", upload("/c1/files/group/g1/old.pdf", { id: "f1" }), existing)).repos.file.save, { externalId: "/c1/files/group/g1/old.pdf" });
  });
});
