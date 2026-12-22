import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { StorageProvider } from "../../models/index.js";
import type { StorageProviderRepo } from "../../repositories/StorageProviderRepo.js";

const mockedAxios = { post: mock.fn(), get: mock.fn(), delete: mock.fn(), put: mock.fn(), patch: mock.fn() };
const getSignedUrl = mock.fn(async () => "https://bucket.example.com/presigned-put");
mock.module("axios", { exports: { default: mockedAxios } });
mock.module("@churchapps/apihelper", {
  exports: {
    EncryptionHelper: {
      encrypt: (v: string) => "enc:" + v,
      decrypt: (v: string) => String(v).replace(/^enc:/, "")
    }
  }
});
mock.module("@aws-sdk/s3-request-presigner", { exports: { getSignedUrl } });

const { ByosAuth } = await import("../ByosAuth.js");
const { GoogleDriveStorageProvider } = await import("../GoogleDriveStorageProvider.js");
const { DropboxStorageProvider } = await import("../DropboxStorageProvider.js");
const { OneDriveStorageProvider } = await import("../OneDriveStorageProvider.js");
const { S3CompatibleStorageProvider } = await import("../S3CompatibleStorageProvider.js");

const futureDate = () => new Date(Date.now() + 60 * 60 * 1000);
const pastDate = () => new Date(Date.now() - 60 * 60 * 1000);

const makeRepo = (rows: StorageProvider[] = []) => ({
  loadByChurchId: mock.fn(async () => rows),
  convertAllToModel: mock.fn((r: StorageProvider[]) => r),
  save: mock.fn(async (m: StorageProvider) => m)
});

// The providers only call loadByChurchId / convertAllToModel / save on the repo.
const asRepo = (repo: Partial<StorageProviderRepo>) => repo as StorageProviderRepo;

const connectedRow = (provider: string, extra: Partial<StorageProvider> = {}): StorageProvider => ({
  id: "row1",
  churchId: "ch1",
  provider,
  enabled: true,
  accessToken: "enc:tok",
  refreshToken: "enc:refresh",
  tokenExpiresAt: futureDate(),
  ...extra
});

beforeEach(() => {
  for (const fn of Object.values(mockedAxios)) fn.mock.resetCalls();
  getSignedUrl.mock.resetCalls();
});

describe("GoogleDriveStorageProvider", () => {
  it("initiates a resumable session and returns a raw-body PUT presign with externalIdField", async () => {
    const row = connectedRow("googledrive", { settings: JSON.stringify({ folderId: "fld1" }) });
    mockedAxios.post.mock.mockImplementation(async () => ({ headers: { location: "https://upload.session/xyz" }, data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    const result = await provider.getUploadUrl("/ch1/files/video.mp4", "video/mp4", 1234);
    assert.deepEqual(result, { url: "https://upload.session/xyz", fields: {}, key: "/ch1/files/video.mp4", method: "PUT", rawBody: true, externalIdField: "id" });
    const [url, body, config] = mockedAxios.post.mock.calls[0].arguments;
    assert.ok(url.includes("uploadType=resumable"));
    assert.deepEqual(body, { name: "video.mp4", parents: ["fld1"] });
    assert.equal(config.headers.Authorization, "Bearer tok");
    assert.equal(config.headers["X-Upload-Content-Type"], "video/mp4");
    assert.equal(config.headers["X-Upload-Content-Length"], "1234");
  });

  it("opens every upload session with the browser's origin so the browser may PUT to it", async () => {
    const row = connectedRow("googledrive", { settings: JSON.stringify({ folderId: "fld1" }) });
    const session = async () => ({ headers: { location: "https://upload.session/xyz" }, data: {} });
    mockedAxios.post.mock.mockImplementation(session);
    mockedAxios.patch.mock.mockImplementation(session);
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [{ id: "drv1" }] } }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    const options = { origin: "https://grace.b1.church" };
    await provider.getUploadUrl("/ch1/files/a.pdf", "application/pdf", 9, options);
    await provider.getPrivateUploadUrl("/ch1/files/a.pdf", "application/pdf", 9, options);
    await provider.getReplaceUploadUrl("/ch1/files/current.zip", "application/zip", 9, options);
    const configs = [...mockedAxios.post.mock.calls, ...mockedAxios.patch.mock.calls].map((c) => c.arguments[2]);
    assert.deepEqual(configs.map((c) => c.headers.Origin), Array(3).fill("https://grace.b1.church"));
  });

  it("sends no Origin for callers without a web origin", async () => {
    const row = connectedRow("googledrive", { settings: JSON.stringify({ folderId: "fld1" }) });
    mockedAxios.post.mock.mockImplementation(async () => ({ headers: { location: "https://upload.session/xyz" }, data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    for (const origin of [undefined, "null", "file://"]) await provider.getUploadUrl("/ch1/files/a.pdf", "application/pdf", 9, { origin });
    assert.ok(mockedAxios.post.mock.calls.every((c) => !("Origin" in c.arguments[2].headers)));
  });

  it("makes the file public on confirmUpload using the drive file id", async () => {
    const row = connectedRow("googledrive");
    mockedAxios.post.mock.mockImplementation(async () => ({ data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    await provider.confirmUpload("driveId9");
    const [url, body] = mockedAxios.post.mock.calls[0].arguments;
    assert.ok(url.includes("/files/driveId9/permissions"));
    assert.deepEqual(body, { role: "reader", type: "anyone" });
  });

  it("creates a key-tagged file when no sync file exists yet", async () => {
    const row = connectedRow("googledrive", { settings: JSON.stringify({ folderId: "fld1" }) });
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [] } }));
    mockedAxios.post.mock.mockImplementation(async () => ({ headers: { location: "https://upload.session/new" }, data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    const result = await provider.getReplaceUploadUrl("/ch1/files/group/t1/current.zip", "application/zip", 99);
    assertObjectContains(result, { url: "https://upload.session/new", method: "PUT", rawBody: true });
    assert.equal(mockedAxios.get.mock.calls[0].arguments[1].params.q, "appProperties has { key='b1Key' and value='/ch1/files/group/t1/current.zip' } and trashed=false");
    assert.deepEqual(mockedAxios.post.mock.calls[0].arguments[1], { name: "current.zip", parents: ["fld1"], appProperties: { b1Key: "/ch1/files/group/t1/current.zip" } });
    assert.equal(mockedAxios.patch.mock.callCount(), 0);
  });

  it("opens a resumable PATCH on the existing sync file instead of creating another", async () => {
    const row = connectedRow("googledrive", { settings: JSON.stringify({ folderId: "fld1" }) });
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [{ id: "drv1", shared: true }] } }));
    mockedAxios.patch.mock.mockImplementation(async () => ({ headers: { location: "https://upload.session/upd" }, data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    const result = await provider.getReplaceUploadUrl("/ch1/files/group/t1/current.zip", "application/zip", 99);
    assertObjectContains(result, { url: "https://upload.session/upd", method: "PUT", rawBody: true });
    const [url, , config] = mockedAxios.patch.mock.calls[0].arguments;
    assert.ok(url.includes("/files/drv1?uploadType=resumable"));
    assert.equal(config.headers["X-Upload-Content-Length"], "99");
    assert.equal(mockedAxios.post.mock.callCount(), 0);
  });

  it("shares an unshared sync file and returns its download url and markers", async () => {
    const row = connectedRow("googledrive");
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [{ id: "drv1", md5Checksum: "m5", modifiedTime: "2026-11-16T00:00:00Z", size: "42", shared: false }] } }));
    mockedAxios.post.mock.mockImplementation(async () => ({ data: {} }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    const info = await provider.getKeyedFileInfo("/ch1/files/group/t1/current.zip");
    assert.deepEqual(info, { url: "https://drive.usercontent.google.com/download?id=drv1&export=download&confirm=t", md5: "m5", modified: "2026-11-16T00:00:00Z", size: 42 });
    assert.ok(mockedAxios.post.mock.calls[0].arguments[0].includes("/files/drv1/permissions"));
  });

  it("returns null info when the sync file has not been uploaded", async () => {
    const row = connectedRow("googledrive");
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { files: [] } }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    assert.equal(await provider.getKeyedFileInfo("/ch1/files/group/t1/current.zip"), null);
  });

  it("mints webContentLink for downloads", async () => {
    const row = connectedRow("googledrive");
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { webContentLink: "https://drive.google.com/uc?id=driveId9&export=download" } }));
    const provider = new GoogleDriveStorageProvider(row, asRepo(makeRepo([row])));
    assert.ok((await provider.getDownloadUrl("driveId9")).includes("driveId9"));
  });
});

describe("DropboxStorageProvider", () => {
  it("returns a temporary upload link as a raw-body POST keyed by path", async () => {
    const row = connectedRow("dropbox");
    mockedAxios.post.mock.mockImplementation(async () => ({ data: { link: "https://content.dropboxapi.com/tmp/abc" } }));
    const provider = new DropboxStorageProvider(row, asRepo(makeRepo([row])));
    const result = await provider.getUploadUrl("/ch1/files/doc.pdf", "application/pdf", 99);
    assert.deepEqual(result, { url: "https://content.dropboxapi.com/tmp/abc", fields: {}, key: "/ch1/files/doc.pdf", method: "POST", rawBody: true, headers: { "Content-Type": "application/octet-stream" } });
    const [url, body] = mockedAxios.post.mock.calls[0].arguments;
    assert.ok(url.includes("get_temporary_upload_link"));
    assert.equal(body.commit_info.path, "/ch1/files/doc.pdf");
    assert.equal(body.commit_info.mode, "overwrite");
  });

  it("mints a temporary link for downloads", async () => {
    const row = connectedRow("dropbox");
    mockedAxios.post.mock.mockImplementation(async () => ({ data: { link: "https://dl.dropboxusercontent.com/tmp/xyz" } }));
    const provider = new DropboxStorageProvider(row, asRepo(makeRepo([row])));
    assert.equal(await provider.getDownloadUrl("/ch1/files/doc.pdf"), "https://dl.dropboxusercontent.com/tmp/xyz");
    assert.deepEqual(mockedAxios.post.mock.calls[0].arguments[1], { path: "/ch1/files/doc.pdf" });
  });

  it("swallows not_found on remove", async () => {
    const row = connectedRow("dropbox");
    mockedAxios.post.mock.mockImplementation(async () => { throw { response: { data: { error_summary: "path_lookup/not_found/..." } } }; });
    const provider = new DropboxStorageProvider(row, asRepo(makeRepo([row])));
    assert.equal(await provider.remove("/ch1/files/doc.pdf"), undefined);
  });
});

describe("OneDriveStorageProvider", () => {
  it("creates an upload session and returns a chunked raw-body PUT", async () => {
    const row = connectedRow("onedrive");
    mockedAxios.post.mock.mockImplementation(async () => ({ data: { uploadUrl: "https://graph.upload/session" } }));
    const provider = new OneDriveStorageProvider(row, asRepo(makeRepo([row])));
    const result = await provider.getUploadUrl("/ch1/files/big.mov", "video/quicktime", 999);
    assert.deepEqual(result, { url: "https://graph.upload/session", fields: {}, key: "/ch1/files/big.mov", method: "PUT", rawBody: true, chunkSize: 20971520 });
    assert.equal(result.chunkSize % 327680, 0);
    const [url, body] = mockedAxios.post.mock.calls[0].arguments;
    assert.ok(url.includes("/me/drive/special/approot:/ch1/files/big.mov:/createUploadSession"));
    assert.equal(body.item["@microsoft.graph.conflictBehavior"], "replace");
  });

  it("mints the pre-authenticated download url", async () => {
    const row = connectedRow("onedrive");
    mockedAxios.get.mock.mockImplementation(async () => ({ data: { "@microsoft.graph.downloadUrl": "https://public.dl/abc" } }));
    const provider = new OneDriveStorageProvider(row, asRepo(makeRepo([row])));
    assert.equal(await provider.getDownloadUrl("/ch1/files/big.mov"), "https://public.dl/abc");
  });
});

describe("S3CompatibleStorageProvider", () => {
  const row: StorageProvider = {
    id: "row1",
    churchId: "ch1",
    provider: "s3",
    apiKey: "AKIA123",
    apiSecret: "enc:secret",
    settings: JSON.stringify({ endpoint: "https://r2.example.com", region: "auto", bucket: "mybucket", publicBase: "https://files.mychurch.org/" })
  };

  it("returns a presigned raw-body PUT", async () => {
    const provider = new S3CompatibleStorageProvider(row);
    const result = await provider.getUploadUrl("/ch1/files/pic.jpg", "image/jpeg", 5);
    assert.deepEqual(result, { url: "https://bucket.example.com/presigned-put", fields: {}, key: "/ch1/files/pic.jpg", method: "PUT", rawBody: true, headers: { "Content-Type": "image/jpeg" } });
    const command = getSignedUrl.mock.calls[0].arguments[1];
    assert.deepEqual(command.input, { Bucket: "mybucket", Key: "ch1/files/pic.jpg", ContentType: "image/jpeg" });
  });

  it("builds stable public urls from publicBase without doubled slashes", async () => {
    const provider = new S3CompatibleStorageProvider(row);
    assert.equal(await provider.getDownloadUrl("/ch1/files/pic.jpg"), "https://files.mychurch.org/ch1/files/pic.jpg");
  });
});

describe("ByosAuth", () => {
  it("returns the decrypted token without refreshing when not expired", async () => {
    const row = connectedRow("dropbox");
    const repo = makeRepo([row]);
    assert.equal(await ByosAuth.getAccessToken(asRepo(repo), row), "tok");
    assert.equal(mockedAxios.post.mock.callCount(), 0);
  });

  it("single-flights concurrent refreshes so a rotating refresh token is consumed once", async () => {
    const row = connectedRow("dropbox", { tokenExpiresAt: pastDate() });
    const repo = makeRepo([{ ...row }]);
    let resolveRefresh: (v: { data: Record<string, unknown> }) => void;
    const pending = new Promise((resolve) => { resolveRefresh = resolve; });
    mockedAxios.post.mock.mockImplementation(() => pending);

    const p1 = ByosAuth.getAccessToken(asRepo(repo), { ...row });
    const p2 = ByosAuth.getAccessToken(asRepo(repo), { ...row });
    resolveRefresh({ data: { access_token: "newTok", refresh_token: "rotated", expires_in: 3600 } });
    assert.equal(await p1, "newTok");
    assert.equal(await p2, "newTok");
    assert.equal(mockedAxios.post.mock.callCount(), 1);
    assert.equal(repo.save.mock.callCount(), 1);

    const saved = repo.save.mock.calls[0].arguments[0];
    assert.equal(saved.accessToken, "enc:newTok");
    assert.equal(saved.refreshToken, "enc:rotated");
    const params = mockedAxios.post.mock.calls[0].arguments[1];
    assert.ok(String(params).includes("grant_type=refresh_token"));
    assert.ok(String(params).includes("refresh_token=refresh"));
  });

  it("skips the network refresh when a warm re-read finds a fresh token", async () => {
    const row = connectedRow("dropbox", { tokenExpiresAt: pastDate() });
    const freshRow = connectedRow("dropbox", { accessToken: "enc:alreadyRefreshed" });
    const repo = makeRepo([freshRow]);
    assert.equal(await ByosAuth.getAccessToken(asRepo(repo), row), "alreadyRefreshed");
    assert.equal(mockedAxios.post.mock.callCount(), 0);
  });
});
