import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { StorageProvider } from "../../models/index.js";
import type { StorageProviderRepo } from "../../repositories/StorageProviderRepo.js";

const mockedAxios = { post: mock.fn(), get: mock.fn(), delete: mock.fn(), put: mock.fn(), patch: mock.fn() };
mock.module("axios", { exports: { default: mockedAxios } });
mock.module("../ByosAuth.js", { exports: { ByosAuth: { getAccessToken: async () => "tok" } } });

const { GoogleDriveStorageProvider } = await import("../GoogleDriveStorageProvider.js");
const { DropboxStorageProvider } = await import("../DropboxStorageProvider.js");
const { OneDriveStorageProvider } = await import("../OneDriveStorageProvider.js");

const row = (provider: string): StorageProvider => ({ id: "row1", churchId: "ch1", provider, enabled: true, settings: JSON.stringify({ folderId: "fld1" }) });
const repo = { save: mock.fn(async (m: StorageProvider) => m) } as unknown as StorageProviderRepo;
const KEY = "/ch1/files/formSubmission/f1/q1/0123456789abcdef0123456789abcdef/Blue Card.pdf";

beforeEach(() => {
  for (const fn of Object.values(mockedAxios)) {
    fn.mock.resetCalls();
    fn.mock.mockImplementation(async () => ({ headers: {}, data: {} }));
  }
});

describe("GoogleDriveStorageProvider form files", () => {
  it("opens a resumable upload tagged with the key and never shares the file", async () => {
    mockedAxios.post.mock.mockImplementation(async () => ({ headers: { location: "https://upload.session/xyz" }, data: {} }));
    const result = await new GoogleDriveStorageProvider(row("googledrive"), repo).getPrivateUploadUrl(KEY, "application/pdf", 1234);
    assert.equal(result.url, "https://upload.session/xyz");
    assert.equal(result.method, "PUT");
    const body = mockedAxios.post.mock.calls[0].arguments[1] as { parents: string[]; appProperties: Record<string, string> };
    assert.deepEqual(body.parents, ["fld1"]);
    assert.equal(body.appProperties.b1Key, KEY);
    assert.ok(mockedAxios.post.mock.calls.every((c) => !String(c.arguments[0]).includes("/permissions")));
  });

  it("finds the uploaded file by key", async () => {
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [{ id: "drive1", size: "2048" }] } }));
    assert.deepEqual(await new GoogleDriveStorageProvider(row("googledrive"), repo).getPrivateFileInfo(KEY), { externalId: "drive1", size: 2048 });
  });

  it("opens the file in Drive rather than through a shared download link", async () => {
    assert.equal(await new GoogleDriveStorageProvider(row("googledrive"), repo).getPrivateOpenUrl("drive1"), "https://drive.google.com/file/d/drive1/view");
  });
});

describe("DropboxStorageProvider form files", () => {
  it("reports a missing upload as null", async () => {
    mockedAxios.post.mock.mockImplementation(async () => { throw Object.assign(new Error("409"), { response: { data: { error_summary: "path/not_found/." } } }); });
    assert.equal(await new DropboxStorageProvider(row("dropbox"), repo).getPrivateFileInfo(KEY), null);
  });

  it("reads the size of an uploaded file", async () => {
    mockedAxios.post.mock.mockImplementation(async () => ({ data: { ".tag": "file", size: 4096 } }));
    assert.deepEqual(await new DropboxStorageProvider(row("dropbox"), repo).getPrivateFileInfo(KEY), { externalId: KEY, size: 4096 });
  });
});

describe("OneDriveStorageProvider form files", () => {
  it("reports a missing upload as null", async () => {
    mockedAxios.get.mock.mockImplementation(async () => { throw Object.assign(new Error("404"), { response: { status: 404 } }); });
    assert.equal(await new OneDriveStorageProvider(row("onedrive"), repo).getPrivateFileInfo(KEY), null);
  });
});
